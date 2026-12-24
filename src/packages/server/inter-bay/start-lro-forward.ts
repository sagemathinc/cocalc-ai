/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import { get as getLroStream } from "@cocalc/conat/lro/client";
import type { LroEvent } from "@cocalc/conat/hub/api/lro";
import type { DStream } from "@cocalc/conat/sync/dstream";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import { getLroClient } from "@cocalc/server/lro/route";
import { updateProjectActiveOperationProgress } from "@cocalc/server/projects/active-operation";

const log = getLogger("server:inter-bay:start-lro-forward");

// A start waits at most this long for its last progress to be forwarded.
const CLOSE_TIMEOUT_MS = 2_000;

type CloseFn = () => Promise<void>;

export async function forwardRemoteStartLroProgress({
  project_id,
  op_id,
  source_bay_id,
}: {
  project_id: string;
  op_id?: string;
  source_bay_id?: string;
}): Promise<CloseFn> {
  if (!op_id) {
    return async () => {};
  }

  const bridge =
    source_bay_id && source_bay_id !== getConfiguredBayId()
      ? getInterBayBridge().projectLro(source_bay_id)
      : undefined;
  if (!bridge) {
    return async () => {};
  }
  let stream: DStream<LroEvent> | undefined;
  let lastIndex = 0;
  let lastProgressTs = -1;
  let closed = false;
  let abandoned = false;
  let pending = Promise.resolve();

  const forwardProgress = (
    event: Extract<LroEvent, { type: "progress" }>,
  ): void => {
    if (closed || event.ts <= lastProgressTs) {
      return;
    }
    lastProgressTs = event.ts;
    pending = pending
      .then(async () => {
        if (abandoned) {
          return;
        }
        await updateProjectActiveOperationProgress({
          project_id,
          op_id,
          phase: event.phase,
          message: event.message,
          progress: event.progress,
          detail: event.detail,
        });
        if (abandoned) {
          return;
        }
        await bridge.publishProgress({
          project_id,
          op_id,
          event,
        });
      })
      .catch((err) => {
        log.warn("unable to forward remote start lro progress", {
          project_id,
          op_id,
          source_bay_id,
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
      log.warn("unable to read remote start lro stream", {
        project_id,
        op_id,
        source_bay_id,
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
        forwardProgress(event);
      }
    }
    lastIndex = events.length;
  };

  const onChange = () => drain();
  const onReset = () => drain();
  const onClosed = () => {
    closed = true;
  };

  const setup = async () => {
    try {
      const client = await getLroClient({
        scope_type: "project",
        scope_id: project_id,
      });
      if (closed) {
        return;
      }
      const opened = await getLroStream({
        op_id,
        scope_type: "project",
        scope_id: project_id,
        client,
        // Forwarding is optional; don't retry forever.
        bootstrapRetry: false,
      });
      if (closed) {
        opened.close();
        return;
      }
      stream = opened;
      stream.on("change", onChange);
      stream.on("reset", onReset);
      stream.on("closed", onClosed);
      drain();
    } catch (err) {
      log.warn("unable to open remote start lro stream", {
        project_id,
        op_id,
        source_bay_id,
        err: `${err}`,
      });
    }
  };
  setup().catch((err) => {
    log.warn("unable to initialize remote start lro forwarding", {
      project_id,
      op_id,
      source_bay_id,
      err: `${err}`,
    });
  });

  return async () => {
    closed = true;
    stream?.removeListener("change", onChange);
    stream?.removeListener("reset", onReset);
    stream?.removeListener("closed", onClosed);
    stream?.close();
    // Each update can take long, and the result of the start waits for this.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    abandoned = true;
  };
}
