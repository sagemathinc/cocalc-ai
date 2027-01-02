/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The life of a VM with a cloud /home: every stop deletes its server and boot disk, so
// what the last save has must be all there is. See cloud-home/__tests__/fake-worker.ts.

import { randomUUID } from "node:crypto";
import { getPool } from "@cocalc/server/test";
import {
  r2,
  cloud,
  letIn,
  newCourseVm,
  read,
  work,
  until,
  ask,
  running,
  server,
  charges,
  failing,
  loseSsh,
  expectLoss,
} from "./cloud-home/__tests__/fake-worker";
import { elapse, setVolume, volumeOf } from "./cloud-home/__tests__/fake-vm";
import { runCloudHomeSaves } from "./cloud-home/lifecycle";
import { requestCloudHomeSave } from "./cloud-home/status";
import { enqueueExpiredComputeVms, updateComputeVm } from "./db";
import { prepareCourseVmRestart } from "./funding/vm-restart";
import { requestScheduledVmState } from "./scheduled-stop";

describe("start and stop", () => {
  it("a stop saves /home and deletes the server with its disk, and the next start has all files on a new one", async () => {
    const vm = await running("a", "b");
    expect(await read(vm)).toMatchObject({
      state: "ready",
      instance_generation: 1,
    });
    expect(await charges(vm)).toEqual(["running..."]);

    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b"]);
    expect(cloud.machines.size).toBe(0);
    expect(cloud.disks.size).toBe(0);
    expect(await charges(vm)).toEqual(["running", "stopped..."]);
    expect((await volumeOf(vm)).restored_instance).toBeNull();

    await ask(vm, "running");
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a", "b"]);
    expect(await read(vm)).toMatchObject({
      state: "ready",
      instance_generation: 2,
      error: null,
    });
    expect(cloud.made).toHaveLength(2);
    expect([...new Set(letIn)]).toEqual([1, 2]);
    expect(await charges(vm)).toEqual(["running", "stopped", "running..."]);

    server(vm).write("c");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(r2.files.sort()).toEqual(["a", "b", "c"]);
  });

  it("nothing happens to a running or a stopped VM at the next looks", async () => {
    const vm = await running("a");
    await work(vm);
    await work(vm, "provision");
    expect(cloud.calls).toEqual(["create"]);
    await ask(vm, "stopped");
    await until(vm, "stopped");
    const { length } = r2.runs;
    await work(vm);
    await work(vm);
    expect(r2.runs).toHaveLength(length);
    expect(cloud.calls).toEqual(
      ["create", "delete", "delete"].slice(0, cloud.calls.length),
    );
    expect((await read(vm)).state).toBe("stopped");
  });

  it("a delete saves /home, and keeps the volume", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, { desired_state: "deleted" });
    await until(vm, "deleted", "delete");
    expect(r2.files).toEqual(["a"]);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    expect((await volumeOf(vm)).state).not.toBe("deleting");
    expect(await charges(vm)).toEqual(["running", "stopped"]);
  });

  it("the same for a VM whose time is over", async () => {
    const vm = await running("a");
    await updateComputeVm(vm.id, { expires_at: new Date(Date.now() - 1000) });
    await enqueueExpiredComputeVms();
    await until(vm, "deleted", "delete");
    expect(r2.files).toEqual(["a"]);
  });
});

describe("a server that isn't there any more", () => {
  it("is replaced, with the last save; and its owner is told what is lost", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await ask(vm, "running");
    await until(vm, "ready");
    server(vm).write("unsaved");
    cloud.drop(cloud.of(vm)!);
    expectLoss("unsaved");
    await until(vm, "ready");
    expect(cloud.made).toHaveLength(3);
    expect(server(vm).files).toEqual(["a"]);
    const { rows } = await getPool().query(
      "SELECT details->>'because' AS because FROM compute_resource_events WHERE resource_id=$1 AND details ? 'because'",
      [(await volumeOf(vm)).id],
    );
    expect(rows.map((r) => r.because)).toContain("server-lost");
  });

  it("while it is to be stopped: it is stopped, and what is left of it deleted", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    cloud.drop(cloud.of(vm)!);
    expectLoss("a");
    await until(vm, "stopped");
    expect(cloud.disks.size).toBe(0);
    expect((await volumeOf(vm)).restored_instance).toBeNull();
  });

  it("one that its user shut down runs again to be saved", async () => {
    const vm = await running("a");
    cloud.of(vm)!.status = "stopped";
    await ask(vm, "stopped");
    await until(vm, "stopped");
    expect(cloud.calls).toContain("start");
    expect(r2.files).toEqual(["a"]);
    expect(cloud.made).toHaveLength(1);
  });

  it("one that was shut down, and is meant to run, is started and not replaced", async () => {
    const vm = await running("a");
    cloud.of(vm)!.status = "stopped";
    await until(vm, "ready");
    await work(vm);
    expect(cloud.of(vm)?.status).toBe("running");
    expect(cloud.made).toHaveLength(1);
    expect(server(vm).files).toEqual(["a"]);
  });
});

it("a disk that can't be deleted yet: the run has ended, and nothing starts beside it", async () => {
  const vm = await running("a");
  cloud.diskStays = true;
  await ask(vm, "stopped");
  expect(await work(vm)).toMatch(/isn't deleted yet/);
  expect(cloud.machines.size).toBe(0);
  expect((await read(vm)).state).not.toBe("stopped");
  expect(await charges(vm)).toEqual(["running", "stopped..."]);
  await ask(vm, "running");
  expect(await work(vm)).toMatch(/isn't deleted yet/);
  expect(cloud.made).toHaveLength(1);
  cloud.diskStays = false;
  await until(vm, "ready");
  expect(server(vm).files).toEqual(["a"]);
});

it("a VM that can't be reached after a restart isn't replaced", async () => {
  const vm = await running("a");
  cloud.of(vm)!.status = "stopped";
  loseSsh();
  jest.useFakeTimers({ advanceTimers: 200 });
  try {
    await work(vm).catch(() => {});
  } finally {
    jest.useRealTimers();
  }
  expect(cloud.made).toHaveLength(1);
  expect(server(vm).files).toEqual(["a"]);
}, 60_000);

describe("paid by a course", () => {
  const stopped = async () => {
    const f = await newCourseVm();
    await until(f.vm, "ready", "provision");
    server(f.vm).write("a");
    await ask(f.vm, "stopped");
    await until(f.vm, "stopped");
    return f;
  };
  const restart = async (vm: { id: string }) => {
    const row = await read(vm);
    const operation = randomUUID();
    await requestScheduledVmState({
      vm: row,
      desired_state: "running",
      actor_kind: "owner",
      idempotency_key: operation,
      prepared_funding: await prepareCourseVmRestart(row, operation, null),
    });
  };

  it("a restart that the course approved gets its files on a new server, once", async () => {
    const { vm, student } = await stopped();
    expect(r2.files).toEqual(["a"]);
    expect(cloud.machines.size + cloud.disks.size).toBe(0);
    await restart(vm);
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
    // (the generation that it was approved for)
    expect(await read(vm)).toMatchObject({ instance_generation: 2 });
    expect(cloud.made).toHaveLength(2);
    expect(await charges(vm)).toEqual([]);
    const { rows } = await getPool().query(
      "SELECT 1 FROM purchases WHERE account_id=$1 AND service<>'credit'",
      [student],
    );
    expect(rows).toEqual([]);
  });

  it("one whose restore failed can be started again", async () => {
    const { vm } = await stopped();
    r2.say({ pull: { exit: 1, stdout: '{"error":"broken"}' } });
    await restart(vm);
    await until(vm, "stopped");
    r2.say({});
    await restart(vm);
    await until(vm, "ready");
    expect(server(vm).files).toEqual(["a"]);
  });

  it("a stop whose save fails ends an hour after what the course has authorized", async () => {
    const { vm } = await newCourseVm();
    await until(vm, "ready", "provision");
    server(vm).write("a");
    r2.say(failing);
    await ask(vm, "stopped");
    const setPaidFor = (minutes: number) =>
      getPool().query(
        "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding,binding,authorized_until}',to_jsonb($2::text)) WHERE id=$1",
        [vm.id, new Date(Date.now() + minutes * 60_000).toISOString()],
      );
    let minutes = 0;
    for (; minutes < 180; minutes += 5) {
      await setPaidFor(20 - minutes);
      await work(vm);
      if ((await read(vm)).state === "stopped") break;
      await elapse(vm, 5 * 60_000);
    }
    expect(minutes).toBeGreaterThanOrEqual(75);
    expect(minutes).toBeLessThanOrEqual(95);
    expectLoss("a");
  });
});

describe("the saves while it runs", () => {
  it("saves what is due, and what its owner asks for", async () => {
    const vm = await running("a");
    await elapse(vm, 24 * 60 * 60_000);
    await runCloudHomeSaves({ look_ms: 50 });
    expect(r2.files).toEqual(["a"]);
    server(vm).write("b");
    const { length } = r2.runs;
    await runCloudHomeSaves({ look_ms: 50 });
    expect(r2.runs).toHaveLength(length);
    await requestCloudHomeSave(await read(vm));
    // (not twice within half a minute)
    const now = Date.now() + 31_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await runCloudHomeSaves({ look_ms: 50 });
    } finally {
      jest.restoreAllMocks();
    }
    expect(r2.files.sort()).toEqual(["a", "b"]);
  });

  describe("while a clean-up removes something", () => {
    const UNDER_WAY =
      "retention_removal_began=NOW(), retention_removal_ended=NULL";
    /** its save is due */
    const due = async () => {
      const vm = await running("a");
      await elapse(vm, 24 * 60 * 60_000);
      return vm;
    };
    const pushes = () => r2.runs.length;

    it("a timed save waits, which is no failure, and begins right after it", async () => {
      const vm = await due();
      await setVolume(vm, UNDER_WAY);
      const before = await volumeOf(vm);
      const n = pushes();
      await runCloudHomeSaves({ look_ms: 50 });
      await runCloudHomeSaves({ look_ms: 50 });
      expect(pushes()).toBe(n);
      expect(await volumeOf(vm)).toEqual(before);
      await setVolume(vm, "retention_removal_ended=NOW()");
      await runCloudHomeSaves({ look_ms: 50 });
      expect(r2.files).toEqual(["a"]);
      expect(await volumeOf(vm)).toMatchObject({
        save_failing_since: null,
        last_push_error_at: null,
        attempts: 0,
        error: null,
      });
    });

    it.each([
      ["its end was never recorded", 31, true],
      ["it goes on for long", 29, false],
    ])("for half an hour at most: %s", async (_, minutes, saves) => {
      const vm = await due();
      await setVolume(
        vm,
        `retention_removal_began=NOW() - interval '${minutes} minutes', retention_removal_ended=NULL, retention_run_id='${randomUUID()}'`,
      );
      await runCloudHomeSaves({ look_ms: 50 });
      expect(r2.files).toEqual(saves ? ["a"] : []);
    });

    it("while the hub only looks, it goes on", async () => {
      const vm = await due();
      await setVolume(vm, `retention_run_id='${randomUUID()}'`);
      await runCloudHomeSaves({ look_ms: 50 });
      expect(r2.files).toEqual(["a"]);
    });

    it("the owner's request doesn't wait", async () => {
      const vm = await due();
      await setVolume(vm, UNDER_WAY);
      await requestCloudHomeSave(await read(vm));
      await runCloudHomeSaves({ look_ms: 50 });
      expect(r2.files).toEqual(["a"]);
    });

    it.each(["stopped", "deleted"] as const)(
      "nor does the last save before it is %s",
      async (end) => {
        const vm = await due();
        await setVolume(vm, UNDER_WAY);
        if (end === "stopped") await ask(vm, "stopped");
        else await updateComputeVm(vm.id, { desired_state: "deleted" });
        await until(vm, end, end === "stopped" ? undefined : "delete");
        expect(r2.files).toEqual(["a"]);
      },
    );
  });

  it("a stopped VM isn't saved", async () => {
    const vm = await running("a");
    await ask(vm, "stopped");
    await until(vm, "stopped");
    await elapse(vm, 24 * 60 * 60_000);
    const save = jest.fn(async () => {});
    await runCloudHomeSaves({ look_ms: 50, save });
    expect(save).not.toHaveBeenCalled();
  });
});
