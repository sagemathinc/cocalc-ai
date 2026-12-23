/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { grantStopPermit } from "@cocalc/conat/project/runner/stop-permits";
import getLogger from "@cocalc/backend/logger";
import { setTimeout as delay } from "node:timers/promises";
import { endsWithin } from "./runtime-lifecycle";

const logger = getLogger("project-host:container-stop");

// The container layer bounds each of its steps to seconds, so a stop takes far
// less than this. No answer by then usually means that the answer was lost,
// e.g., the message router restarted meanwhile.
const STOP_REPLY_TIMEOUT_MS = 5 * 60_000;
const IDLE_POLL_MS = 1_000;

// Stops a project's container and returns only when the container layer is done
// with the project, whether or not its answer arrived. The caller holds the
// project's place in the lifecycle queue, and the next start resets scratch and
// restores files before it reaches the container layer: letting it begin while
// the old container is still going away would be unsafe.
//
// Without an answer, or when the call failed, the request itself can still be on
// its way. A stop arriving after this returned would remove the next container,
// which has the same name. So its permit is withdrawn first: from then on the
// container layer refuses to begin it, and only one that already runs is left to
// wait for.
//
// undefined: there was no answer; the caller checks the state.
export async function stopContainerAndSettle<T>({
  project_id,
  stop,
  isBusy,
  reply_timeout_ms = STOP_REPLY_TIMEOUT_MS,
  poll_ms = IDLE_POLL_MS,
}: {
  project_id: string;
  stop: (opts: { permit: string }) => Promise<T>;
  /** Whether the container layer still works on the project. */
  isBusy: () => boolean;
  reply_timeout_ms?: number;
  poll_ms?: number;
}): Promise<T | undefined> {
  const { permit, withdraw } = grantStopPermit();
  try {
    const outcome = stop({ permit }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const answered = await endsWithin(outcome, reply_timeout_ms);
    if (!answered) {
      logger.warn("no answer from the container stop", {
        project_id,
        reply_timeout_ms,
        still_working: isBusy(),
      });
    }
    withdraw();
    while (isBusy()) await delay(poll_ms);
    if (!answered) return undefined;
    const result = await outcome;
    if ("error" in result) throw result.error;
    return result.value;
  } finally {
    withdraw();
  }
}
