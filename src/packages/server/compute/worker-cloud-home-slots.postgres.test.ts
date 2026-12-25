/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The compute worker itself, with its loop. In a file of its own: it works on every VM
// that the database has.

import { randomUUID } from "node:crypto";
import {
  ask,
  newVm,
  r2,
  read,
  running,
  until,
} from "./cloud-home/__tests__/fake-worker";
import { enqueueComputeWork } from "./db";
import { startComputeVmWorker } from "./worker";

it("a long restore takes none of the worker's slots", async () => {
  const slow = await running("a");
  await ask(slow, "stopped");
  await until(slow, "stopped");
  const pulls = () => r2.runs.filter(({ op }) => op === "pull").length;
  const before = pulls();
  r2.say({ pull: { sleep: 5 } });
  await ask(slow, "running");
  const stop = startComputeVmWorker({ interval_ms: 100, concurrency: 1 });
  try {
    while (pulls() === before) {
      await new Promise((done) => setTimeout(done, 50));
    }
    const other = await newVm({ desired_state: "deleted", state: "deleting" });
    await enqueueComputeWork({
      resource_id: other.id,
      action: "delete",
      idempotency_key: randomUUID(),
    });
    while (!(await read(other)).deleted_at) {
      await new Promise((done) => setTimeout(done, 50));
    }
    expect((await read(slow)).state).toBe("starting");
    while ((await read(slow)).state !== "ready") {
      await new Promise((done) => setTimeout(done, 50));
    }
  } finally {
    stop();
    // (what it has begun beside its work: nothing of it may outlast the database)
    await new Promise((done) => setTimeout(done, 1000));
  }
}, 30_000);
