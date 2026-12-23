/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import {
  noteAbandonedRestart,
  resetProjectRuntimeLifecycleForTesting,
  withProjectRuntimeLifecycle,
} from "./runtime-lifecycle";
import { upsertProject } from "./sqlite/projects";
import { answerStopRequest } from "./stop-request";

// lets promises settle without moving the clock
async function settle() {
  await jest.advanceTimersByTimeAsync(0);
}

describe("answering a request to stop a project", () => {
  let project_id: string;
  let events: string[];

  beforeEach(() => {
    jest.useFakeTimers();
    project_id = randomUUID();
    events = [];
    resetProjectRuntimeLifecycleForTesting();
    upsertProject({ project_id, runtime_lifecycle_revision: 0 });
  });
  afterEach(() => jest.useRealTimers());

  function longStart() {
    let finish!: () => void;
    const running = withProjectRuntimeLifecycle({
      project_id,
      operation: "a start",
      fn: async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        events.push("start-end");
      },
    });
    return async () => {
      finish();
      await running;
      await settle();
    };
  }

  function request(opts: {
    caller_timeout_ms?: number;
    part_of_restart?: boolean;
    ready?: () => Promise<unknown>;
  }) {
    const answer: { value?: unknown; error?: any } = {};
    void answerStopRequest({
      project_id,
      part_of_restart: false,
      ready: async () => undefined,
      abandon: () => noteAbandonedRestart(project_id, 2),
      stop: async ({ max_wait_ms }) =>
        await withProjectRuntimeLifecycle({
          project_id,
          operation: "a stop",
          revision: 2,
          max_wait_ms,
          fn: async () => {
            events.push("stop");
            return "stopped";
          },
        }),
      ...opts,
    }).then(
      (value) => (answer.value = value),
      (error) => (answer.error = error),
    );
    return answer;
  }

  test("a plain stop behind a long start answers in time and still runs", async () => {
    const finishStart = longStart();
    const answer = request({ caller_timeout_ms: 30_000 });
    await jest.advanceTimersByTimeAsync(24_000);
    expect(answer).toEqual({});
    await jest.advanceTimersByTimeAsync(1_000);
    expect(answer.error).toMatchObject({
      code: 503,
      message: expect.stringContaining("continues on its host"),
    });
    await jest.advanceTimersByTimeAsync(20 * 60_000);
    expect(events).toEqual([]);
    await finishStart();
    expect(events).toEqual(["start-end", "stop"]);
  });

  test("the stop of a restart gives up with the reason and never runs", async () => {
    const finishStart = longStart();
    const answer = request({
      caller_timeout_ms: 30_000,
      part_of_restart: true,
    });
    await jest.advanceTimersByTimeAsync(24_000);
    expect(answer.error).toMatchObject({
      code: 503,
      message: expect.stringContaining(
        "a start of this project has been running for 24 seconds",
      ),
    });
    await finishStart();
    expect(events).toEqual(["start-end"]);
  });

  test("a caller that waits longer gets the result of a slow stop", async () => {
    const finishStart = longStart();
    const answer = request({ caller_timeout_ms: 3 * 60_000 });
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    expect(answer).toEqual({});
    await finishStart();
    expect(answer).toEqual({ value: "stopped" });
  });

  test.each([undefined, 0, NaN, Infinity])(
    "without a usable time (%p) it waits for the stop",
    async (caller_timeout_ms) => {
      const finishStart = longStart();
      const answer = request({ caller_timeout_ms, part_of_restart: true });
      await jest.advanceTimersByTimeAsync(20 * 60_000);
      expect(answer).toEqual({});
      await finishStart();
      expect(answer).toEqual({ value: "stopped" });
    },
  );

  test.each([
    [false, "it stops the project when it is ready", ["stop"]],
    [true, "try again in a few minutes", []],
  ])(
    "while the host starts up (restart: %p)",
    async (part_of_restart, message, after) => {
      let becomeReady!: () => void;
      const answer = request({
        caller_timeout_ms: 30_000,
        part_of_restart,
        ready: () => new Promise<void>((resolve) => (becomeReady = resolve)),
      });
      await jest.advanceTimersByTimeAsync(25_000);
      expect(answer.error?.message).toContain("host is still starting up");
      expect(answer.error?.message).toContain(message);
      // a start from before the restart arrives while the host starts up
      const oldStart = withProjectRuntimeLifecycle({
        project_id,
        revision: 1,
        is_start: true,
        fn: async () => {
          events.push("old start");
        },
      });
      if (part_of_restart) {
        await expect(oldStart).rejects.toThrow("a restart with 2 came later");
      } else {
        await oldStart;
        events.length = 0;
      }
      becomeReady();
      await settle();
      expect(events).toEqual(after);
    },
  );
});
