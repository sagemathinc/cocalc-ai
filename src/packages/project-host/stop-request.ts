/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import { replyWithin } from "./runtime-lifecycle";

const logger = getLogger("project-host:stop-request");

// The host answers this much before its caller gives up, so that the user sees
// what is going on, not a timeout.
const ANSWER_EARLIER_MS = 5_000;
// The queue's own error says what the project is busy with, so it comes first.
const GIVE_UP_EARLIER_MS = 1_000;

// Answers a request to stop a project before its caller gives up waiting.
//
// A plain stop is never dropped for taking long: many callers send it once and
// don't try again, and the project must not keep running because it was busy
// just then.
// The stop of a restart is different. Its caller starts the project only after a
// successful stop, so running it after the caller gave up would turn the restart
// into a stop. It runs only if its turn comes in time.
//
// Without caller_timeout_ms (an older hub) the answer comes when the stop ends.
export async function answerStopRequest<T>({
  project_id,
  caller_timeout_ms,
  part_of_restart,
  abandon,
  ready,
  stop,
}: {
  project_id: string;
  caller_timeout_ms?: number;
  part_of_restart: boolean;
  /** This restart gave up before its stop reached the project's queue. */
  abandon: () => void;
  /** Resolves when the host can work on projects. */
  ready: () => Promise<unknown>;
  stop: (opts: { max_wait_ms?: number }) => Promise<T>;
}): Promise<T> {
  if (
    typeof caller_timeout_ms !== "number" ||
    !(caller_timeout_ms > 2 * ANSWER_EARLIER_MS) ||
    caller_timeout_ms > 24 * 60 * 60_000
  ) {
    await ready();
    return await stop({});
  }
  const answer_ms = caller_timeout_ms - ANSWER_EARLIER_MS;
  const deadline = performance.now() + answer_ms;
  let host_ready = false;
  let answered = false;
  const work = (async () => {
    await ready();
    host_ready = true;
    if (!part_of_restart) return await stop({});
    if (answered || performance.now() >= deadline) {
      // not answered: the timer is late because the process was busy
      abandon();
      throw startingUp(part_of_restart);
    }
    return await stop({
      max_wait_ms: Math.max(
        1,
        deadline - performance.now() - GIVE_UP_EARLIER_MS,
      ),
    });
  })();
  work.catch((err) => {
    if (answered) {
      logger.warn("stop failed after its caller was answered", {
        project_id,
        err: `${err}`,
      });
    }
  });
  return await replyWithin(work, answer_ms, () => {
    answered = true;
    if (host_ready) {
      return "the project is still stopping, which takes longer than usual; it continues on its host, so try again in a few minutes";
    }
    if (part_of_restart) abandon();
    return startingUp(part_of_restart).message;
  });
}

function startingUp(part_of_restart: boolean): Error {
  return Object.assign(
    new Error(
      part_of_restart
        ? "the project's host is still starting up; try again in a few minutes"
        : "the project's host is still starting up; it stops the project when it is ready",
    ),
    { code: 503 },
  );
}
