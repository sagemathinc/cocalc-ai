import { randomUUID } from "node:crypto";
import { getProject, upsertProject } from "./sqlite/projects";
import {
  applyProjectRuntimeAuthorityUpdate,
  MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT,
  replyWithin,
  resetProjectRuntimeLifecycleForTesting,
  withProjectRuntimeLifecycle,
} from "./runtime-lifecycle";

describe("project runtime lifecycle", () => {
  let project_id: string;

  beforeEach(() => {
    project_id = randomUUID();
    resetProjectRuntimeLifecycleForTesting();
    upsertProject({ project_id, runtime_lifecycle_revision: 0 });
  });

  test("serializes a stale start behind stop and rejects it", async () => {
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const events: string[] = [];
    const stop = withProjectRuntimeLifecycle({
      project_id,
      revision: 2,
      require_revision: true,
      fn: async () => {
        events.push("stop");
        await stopGate;
      },
    });
    const staleStart = withProjectRuntimeLifecycle({
      project_id,
      revision: 1,
      fn: async () => {
        events.push("stale-start");
      },
    });

    await Promise.resolve();
    releaseStop();
    await stop;
    await expect(staleStart).rejects.toThrow("stale runtime lifecycle");
    expect(events).toEqual(["stop"]);
    expect(getProject(project_id)?.runtime_lifecycle_revision).toBe(2);
  });

  test("lets an older active start finish only before the fenced stop", async () => {
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const events: string[] = [];
    const oldStart = withProjectRuntimeLifecycle({
      project_id,
      revision: 0,
      fn: async () => {
        events.push("start-begin");
        await startGate;
        events.push("start-end");
      },
    });
    const stop = withProjectRuntimeLifecycle({
      project_id,
      revision: 1,
      require_revision: true,
      fn: async () => {
        events.push("stop");
      },
    });

    await Promise.resolve();
    expect(events).toEqual(["start-begin"]);
    releaseStart();
    await Promise.all([oldStart, stop]);
    expect(events).toEqual(["start-begin", "start-end", "stop"]);
    expect(getProject(project_id)?.runtime_lifecycle_revision).toBe(1);
  });

  test("allows legacy starts only before the first fenced stop", async () => {
    await expect(
      withProjectRuntimeLifecycle({
        project_id,
        fn: async () => "legacy",
      }),
    ).resolves.toBe("legacy");
    await withProjectRuntimeLifecycle({
      project_id,
      revision: 1,
      require_revision: true,
      fn: async () => undefined,
    });
    await expect(
      withProjectRuntimeLifecycle({
        project_id,
        fn: async () => undefined,
      }),
    ).rejects.toThrow("runtime lifecycle revision required");
  });

  test.each(["user sync", "authorized-key sync", "project registration"])(
    "rejects a stale delayed %s after a newer restart fence",
    async (operation) => {
      await withProjectRuntimeLifecycle({
        project_id,
        revision: 4,
        require_revision: true,
        fn: async () => undefined,
      });

      await expect(
        withProjectRuntimeLifecycle({
          project_id,
          revision: 3,
          fn: async () => operation,
        }),
      ).rejects.toThrow("stale runtime lifecycle");
    },
  );

  test("authority updates do not wait behind a start that hangs", async () => {
    let releaseStart!: () => void;
    const hung = withProjectRuntimeLifecycle({
      project_id,
      revision: 2,
      fn: async () =>
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        }),
    });
    await Promise.resolve();

    expect(
      applyProjectRuntimeAuthorityUpdate({
        project_id,
        revision: 2,
        fn: () => "users",
      }),
    ).toBe("users");
    // The restart fence still holds without the queue.
    expect(() =>
      applyProjectRuntimeAuthorityUpdate({
        project_id,
        revision: 1,
        fn: () => "stale",
      }),
    ).toThrow("stale runtime lifecycle");
    expect(() =>
      applyProjectRuntimeAuthorityUpdate({ project_id, fn: () => "legacy" }),
    ).toThrow("runtime lifecycle revision required");
    // A newer authority revision is recorded, fencing older queued work.
    applyProjectRuntimeAuthorityUpdate({
      project_id,
      revision: 3,
      fn: () => undefined,
    });
    expect(getProject(project_id)?.runtime_lifecycle_revision).toBe(3);
    const staleStop = withProjectRuntimeLifecycle({
      project_id,
      revision: 2,
      fn: async () => "stop",
    });

    releaseStart();
    await hung;
    await expect(staleStop).rejects.toThrow("stale runtime lifecycle");
  });

  test("caps the operations one project can queue", async () => {
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const running = [
      withProjectRuntimeLifecycle({ project_id, fn: async () => await gate }),
    ];
    for (let i = 1; i < MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT; i++) {
      running.push(
        withProjectRuntimeLifecycle({ project_id, fn: async () => undefined }),
      );
    }

    const refused = withProjectRuntimeLifecycle({
      project_id,
      fn: async () => undefined,
    });
    await expect(refused).rejects.toThrow(
      `${MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT} runtime lifecycle operations waiting`,
    );
    await expect(refused).rejects.toMatchObject({ code: 503 });
    // Other projects on the host are unaffected.
    const other = randomUUID();
    upsertProject({ project_id: other, runtime_lifecycle_revision: 0 });
    await expect(
      withProjectRuntimeLifecycle({ project_id: other, fn: async () => "ok" }),
    ).resolves.toBe("ok");

    releaseStart();
    await Promise.all(running);
    await expect(
      withProjectRuntimeLifecycle({ project_id, fn: async () => "after" }),
    ).resolves.toBe("after");
  });

  describe("a stop that hangs", () => {
    function hang() {
      let finish!: () => void;
      const events: string[] = [];
      const running = withProjectRuntimeLifecycle({
        project_id,
        operation: "a stop",
        fn: async () => {
          events.push("stop-begin");
          await new Promise<void>((resolve) => (finish = resolve));
          events.push("stop-end");
        },
      });
      return { events, running, finish: () => finish() };
    }

    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    test("fails a later restart clearly, and never runs it afterwards", async () => {
      const { events, running, finish } = hang();
      await expect(
        withProjectRuntimeLifecycle({
          project_id,
          max_wait_ms: 20,
          fn: async () => {
            events.push("restart");
          },
        }),
      ).rejects.toMatchObject({
        code: 503,
        message: expect.stringMatching(
          /^a stop of this project has been running for \d+ seconds and has not finished/,
        ),
      });
      finish();
      await running;
      await wait(20);
      expect(events).toEqual(["stop-begin", "stop-end"]);
    });

    test("keeps those behind one that gave up waiting for the hung one", async () => {
      const { events, running, finish } = hang();
      const gaveUp = withProjectRuntimeLifecycle({
        project_id,
        max_wait_ms: 10,
        fn: async () => {
          events.push("gave-up");
        },
      });
      const start = withProjectRuntimeLifecycle({
        project_id,
        fn: async () => {
          events.push("start");
        },
      });
      await expect(gaveUp).rejects.toThrow("has not finished");
      await wait(30);
      // nothing runs beside the hung stop, not even after the one between
      // them has left
      expect(events).toEqual(["stop-begin"]);
      finish();
      await Promise.all([running, start]);
      expect(events).toEqual(["stop-begin", "stop-end", "start"]);
    });

    test("gives its place back, so the project is not refused for good", async () => {
      const { running, finish } = hang();
      for (
        let i = 0;
        i < 2 * MAX_QUEUED_LIFECYCLE_OPERATIONS_PER_PROJECT;
        i++
      ) {
        await expect(
          withProjectRuntimeLifecycle({
            project_id,
            max_wait_ms: 1,
            fn: async () => undefined,
          }),
        ).rejects.toThrow("has not finished");
      }
      finish();
      await running;
      await expect(
        withProjectRuntimeLifecycle({ project_id, fn: async () => "ok" }),
      ).resolves.toBe("ok");
    });

    test("keeps the newer revision of a restart that gave up", async () => {
      const { events, running, finish } = hang();
      const delayedStart = withProjectRuntimeLifecycle({
        project_id,
        revision: 1,
        fn: async () => {
          events.push("delayed-start");
        },
      });
      delayedStart.catch(() => undefined);
      await expect(
        withProjectRuntimeLifecycle({
          project_id,
          revision: 2,
          require_revision: true,
          max_wait_ms: 10,
          fn: async () => undefined,
        }),
      ).rejects.toThrow("has not finished");
      expect(getProject(project_id)?.runtime_lifecycle_revision).toBe(2);
      finish();
      await running;
      await expect(delayedStart).rejects.toThrow("stale runtime lifecycle");
      expect(events).toEqual(["stop-begin", "stop-end"]);
    });

    test("others wait for it without a limit", async () => {
      const { events, running, finish } = hang();
      const timers = jest.spyOn(global, "setTimeout");
      const keys = withProjectRuntimeLifecycle({
        project_id,
        fn: async () => {
          events.push("keys");
        },
      });
      expect(timers).not.toHaveBeenCalled();
      timers.mockRestore();
      await wait(20);
      finish();
      await Promise.all([running, keys]);
      expect(events).toEqual(["stop-begin", "stop-end", "keys"]);
    });

    test("answers its own caller while it goes on and keeps its place", async () => {
      const { events, running, finish } = hang();
      await expect(
        replyWithin(running, 10, () => "still stopping"),
      ).rejects.toMatchObject({ code: 503, message: "still stopping" });
      const start = withProjectRuntimeLifecycle({
        project_id,
        fn: async () => {
          events.push("start");
        },
      });
      await wait(20);
      expect(events).toEqual(["stop-begin"]);
      finish();
      await start;
      expect(events).toEqual(["stop-begin", "stop-end", "start"]);
    });
  });
});
