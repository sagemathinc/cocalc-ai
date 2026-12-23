/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { assertStopPermitted } from "@cocalc/conat/project/runner/stop-permits";
import { randomUUID } from "node:crypto";
import { stopContainerAndSettle } from "./container-stop";
import {
  resetProjectRuntimeLifecycleForTesting,
  withProjectRuntimeLifecycle,
} from "./runtime-lifecycle";
import { upsertProject } from "./sqlite/projects";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("stopping a container and waiting for the container layer", () => {
  let project_id: string;

  beforeEach(() => {
    project_id = randomUUID();
    resetProjectRuntimeLifecycleForTesting();
    upsertProject({ project_id, runtime_lifecycle_revision: 0 });
  });

  // stop's answer never comes (reject: it fails at once); the container layer
  // works on until busy is set to false
  async function startBehindStop(stop: () => Promise<unknown>) {
    const events: string[] = [];
    const layer = { busy: true };
    const stopping = withProjectRuntimeLifecycle({
      project_id,
      fn: async () =>
        await stopContainerAndSettle({
          project_id,
          stop,
          isBusy: () => layer.busy,
          reply_timeout_ms: 10,
          poll_ms: 5,
        }),
    }).then(
      () => events.push("stop-settled"),
      () => events.push("stop-failed"),
    );
    const start = withProjectRuntimeLifecycle({
      project_id,
      // what a start does before it reaches the container layer
      fn: async () => {
        events.push("reset-scratch");
      },
    });
    await wait(60);
    return { events, layer, done: Promise.all([stopping, start]) };
  }

  test("a start does not begin while the old container is still being removed", async () => {
    const { events, layer, done } = await startBehindStop(
      () => new Promise(() => {}),
    );
    expect(events).toEqual([]);
    layer.busy = false;
    await done;
    expect(events).toEqual(["stop-settled", "reset-scratch"]);
  });

  test("nor when the stop's call failed but the container layer goes on", async () => {
    const { events, layer, done } = await startBehindStop(async () => {
      throw Error("connection lost");
    });
    expect(events).toEqual([]);
    layer.busy = false;
    await done;
    expect(events).toEqual(["stop-failed", "reset-scratch"]);
  });

  test("returns the answer of a normal stop at once", async () => {
    await expect(
      stopContainerAndSettle({
        project_id,
        stop: async () => ({ state: "opened" }),
        isBusy: () => false,
      }),
    ).resolves.toEqual({ state: "opened" });
  });

  test.each([
    ["no answer comes", undefined, undefined],
    ["the call fails at once", Error("connection lost"), "connection lost"],
  ])(
    "when %s, the delayed request can't touch the next container",
    async (_, failure, thrown) => {
      // The container layer is idle all along; the request is still on its way.
      const events: string[] = [];
      let deliver!: () => void;
      const stopping = withProjectRuntimeLifecycle({
        project_id,
        fn: async () =>
          await stopContainerAndSettle({
            project_id,
            stop: async ({ permit }) => {
              deliver = () => {
                assertStopPermitted({ project_id, permit });
                events.push("container-removed");
              };
              if (failure) throw failure;
              await new Promise(() => {});
            },
            isBusy: () => false,
            // the failure comes long before this
            reply_timeout_ms: failure ? 60_000 : 20,
            poll_ms: 5,
          }),
      });
      const start = withProjectRuntimeLifecycle({
        project_id,
        fn: async () => {
          events.push("next-start");
        },
      });
      if (thrown) await expect(stopping).rejects.toThrow(thrown);
      else await expect(stopping).resolves.toBe(undefined);
      await start;
      expect(() => deliver()).toThrow("came too late");
      expect(events).toEqual(["next-start"]);
    },
  );

  test("a request still on its way is refused while an earlier one is waited for", async () => {
    const layer = { busy: true };
    let deliver!: () => void;
    const stopping = stopContainerAndSettle({
      project_id,
      stop: async ({ permit }) => {
        deliver = () => assertStopPermitted({ project_id, permit });
        deliver(); // in time
        await new Promise(() => {});
      },
      isBusy: () => layer.busy,
      reply_timeout_ms: 10,
      poll_ms: 5,
    });
    await wait(60);
    expect(() => deliver()).toThrow("came too late");
    layer.busy = false;
    await expect(stopping).resolves.toBe(undefined);
  });
});
