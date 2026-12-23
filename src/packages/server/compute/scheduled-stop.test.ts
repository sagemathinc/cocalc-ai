import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById, updateComputeVmIf } from "./db";
import { ensureComputeScheduledStopSchema } from "./schema";
import {
  createStopSchedule,
  startStopSchedule,
  extendScheduledVmStop,
  requestScheduledVmState,
  enqueueScheduledComputeStops,
  scheduledStopLockKey,
} from "./scheduled-stop";
import type { ComputeVmRow } from "./types";
import type { ComputeWorkRow } from "./types";
import { handleComputeWork } from "./worker";
import { stopProviderComputeVm, deleteProviderComputeVm } from "./provider";

jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: "running",
    instance: { public_ip: "192.0.2.1" },
  })),
  stopProviderComputeVm: jest.fn(async () => {}),
  deleteProviderComputeVm: jest.fn(async () => {}),
  detachNebiusComputeVmForIntentionalStop: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
}));

describe("scheduled stop policy", () => {
  const now = 1_000_000;
  it("defaults new VMs to six hours and preserves an explicit opt-out", () => {
    expect(createStopSchedule(undefined, false, now)).toEqual({
      stop_after_minutes: 360,
      stop_at: new Date(now + 360 * 60000),
      stop_generation: 1,
    });
    expect(createStopSchedule(null, false, now).stop_at).toBeNull();
  });
  it.each([0, -1, 0.5, NaN, Infinity, 525601, "60"])(
    "rejects invalid duration %s",
    (value) => {
      expect(() => createStopSchedule(value as number)).toThrow(
        "stop_after_minutes",
      );
    },
  );
  it("does not authorize an agent to create an untimed or longer VM", () => {
    expect(() => createStopSchedule(null, true)).toThrow("owner approval");
    expect(() => createStopSchedule(361, true)).toThrow("owner approval");
    expect(createStopSchedule(60, true).stop_after_minutes).toBe(60);
  });
  it("reuses the saved choice on owner restart, but never refreshes a running timer implicitly", () => {
    const vm = {
      ...createStopSchedule(60, false, now),
      desired_state: "stopped",
    } as ComputeVmRow;
    expect(startStopSchedule(vm, undefined, false, now + 1000).stop_at).toEqual(
      new Date(now + 1000 + 60 * 60000),
    );
    vm.desired_state = "running";
    expect(startStopSchedule(vm, undefined, false, now + 1000).stop_at).toEqual(
      vm.stop_at,
    );
  });
  it("preserves legacy no-timer starts and an agent's existing deadline", () => {
    expect(
      startStopSchedule(
        { desired_state: "stopped" } as ComputeVmRow,
        undefined,
        false,
        now,
      ).stop_at,
    ).toBeNull();
    const vm = {
      ...createStopSchedule(60, false, now),
      desired_state: "stopped",
    } as ComputeVmRow;
    expect(startStopSchedule(vm, undefined, true, now + 1000).stop_at).toEqual(
      vm.stop_at,
    );
    expect(() => startStopSchedule(vm, 60, true, now + 1000)).toThrow(
      "owner approval",
    );
    expect(() => startStopSchedule(vm, null, true, now + 1000)).toThrow(
      "owner approval",
    );
    expect(() =>
      startStopSchedule(vm, undefined, true, now + 60 * 60000),
    ).toThrow("owner approval");
    expect(startStopSchedule(vm, 1, true, now + 1000).stop_after_minutes).toBe(
      1,
    );
  });
});

describe("durable scheduled stops", () => {
  const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
  beforeAll(async () => {
    await before({ noConat: true });
    await ensureComputeScheduledStopSchema();
  }, 30000);
  afterAll(after);
  beforeEach(async () => {
    jest.clearAllMocks();
    await getPool().query("DELETE FROM compute_resource_work");
    await getPool().query("DELETE FROM compute_resource_events");
    await getPool().query("DELETE FROM compute_vms");
  });
  async function vm(
    bay = getConfiguredBayId(),
    deadline: Date | null = new Date(Date.now() - 60000),
  ) {
    const { rows } = await getPool().query<ComputeVmRow>(
      `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,state,desired_state,stop_at,stop_after_minutes,stop_generation,boot_disk_id)
       VALUES ($1::uuid,$2,$3,'timer-test',$1::uuid::text || '.example',2,'account-prepaid','ready','running',$4,360,1,'retained-disk') RETURNING *`,
      [randomUUID(), randomUUID(), bay, deadline],
    );
    return rows[0];
  }
  it("atomically queues a stop, not deletion, and is retry-safe and bay-local", async () => {
    const due = await vm();
    const remote = await vm("other-bay");
    const legacy = await vm(getConfiguredBayId(), null);
    expect(await enqueueScheduledComputeStops()).toBe(1);
    expect(await enqueueScheduledComputeStops()).toBe(0);
    expect(await getComputeVmById(due.id)).toMatchObject({
      desired_state: "stopped",
      state: "stopping",
      boot_disk_id: "retained-disk",
      deleted_at: null,
    });
    expect((await getComputeVmById(remote.id))!.desired_state).toBe("running");
    expect((await getComputeVmById(legacy.id))!.desired_state).toBe("running");
    expect(
      (await getPool().query("SELECT action FROM compute_resource_work")).rows,
    ).toEqual([{ action: "reconcile" }]);
  });
  it("owner restart establishes a new generation and repeated request cannot slide it", async () => {
    const due = await vm();
    await enqueueScheduledComputeStops();
    const stopped = (await getComputeVmById(due.id))!;
    const opts = {
      vm: stopped,
      desired_state: "running" as const,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    };
    const started = await requestScheduledVmState(opts);
    expect(started.stop_generation).toBe(2);
    expect(started.stop_at!.valueOf()).toBeGreaterThan(Date.now());
    expect((await requestScheduledVmState(opts)).stop_at).toEqual(
      started.stop_at,
    );
    expect(await enqueueScheduledComputeStops()).toBe(0);
    expect(
      (
        await getPool().query("SELECT action FROM compute_resource_work")
      ).rows.every(({ action }) => action === "reconcile"),
    ).toBe(true);
  });
  it("updates a running VM shutdown timer without changing its ready state", async () => {
    const running = await vm(
      getConfiguredBayId(),
      new Date(Date.now() + 3_600_000),
    );
    const updated = await requestScheduledVmState({
      vm: running,
      desired_state: "running",
      stop_after_minutes: 120,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    expect(updated).toMatchObject({
      desired_state: "running",
      state: "ready",
      stop_after_minutes: 120,
      stop_generation: 2,
    });
    expect(updated.stop_at!.valueOf()).toBeGreaterThan(
      Date.now() + 119 * 60_000,
    );
  });
  describe("extending the auto-stop", () => {
    const extend = async (row: ComputeVmRow, opts: any = {}) =>
      await extendScheduledVmStop({
        vm_id: row.id,
        owner_account_id: row.owner_account_id,
        extend_minutes: 60,
        stop_generation: row.stop_generation ?? 0,
        idempotency_key: randomUUID(),
        ...opts,
      });
    const inMinutes = (n: number) => new Date(Date.now() + n * 60_000);

    it("moves the current deadline, each request once, and keeps the saved choice", async () => {
      const seen = await vm(getConfiguredBayId(), inMinutes(10));
      const idempotency_key = randomUUID();
      const first = await extend(seen, { idempotency_key });
      expect(first.stop_at!.valueOf()).toBe(
        seen.stop_at!.valueOf() + 60 * 60_000,
      );
      expect((await extend(seen, { idempotency_key })).stop_at).toEqual(
        first.stop_at,
      );
      // another view that still shows the old deadline adds to the new one
      const second = await extend(seen);
      expect(second.stop_at!.valueOf()).toBe(
        seen.stop_at!.valueOf() + 120 * 60_000,
      );
      expect(second).toMatchObject({
        stop_after_minutes: 360,
        stop_generation: seen.stop_generation,
        state: "ready",
        desired_state: "running",
      });
    });

    it("starts nothing when the VM stopped meanwhile", async () => {
      const seen = await vm(getConfiguredBayId(), inMinutes(10));
      const stopped = await requestScheduledVmState({
        vm: seen,
        desired_state: "stopped",
        actor_kind: "human",
        idempotency_key: randomUUID(),
      });
      for (const stop_generation of [
        seen.stop_generation,
        stopped.stop_generation,
      ]) {
        await expect(extend(seen, { stop_generation })).rejects.toThrow(
          "no longer running",
        );
      }
      expect(await getComputeVmById(seen.id)).toMatchObject({
        desired_state: "stopped",
        stop_at: seen.stop_at,
      });
    });

    it("refuses a VM that was started again, is past its deadline or expired, or is not the caller's", async () => {
      const seen = await vm(getConfiguredBayId(), inMinutes(10));
      const stopped = await requestScheduledVmState({
        vm: seen,
        desired_state: "stopped",
        actor_kind: "human",
        idempotency_key: randomUUID(),
      });
      const restarted = await requestScheduledVmState({
        vm: stopped,
        desired_state: "running",
        stop_after_minutes: 600,
        actor_kind: "human",
        idempotency_key: randomUUID(),
      });
      await expect(extend(seen)).rejects.toThrow("started again");
      expect((await getComputeVmById(seen.id))!.stop_at).toEqual(
        restarted.stop_at,
      );
      await expect(
        extend(restarted, { owner_account_id: randomUUID() }),
      ).rejects.toThrow("belongs to another bay");
      await expect(extend(restarted, { extend_minutes: 0 })).rejects.toThrow(
        "extend_minutes",
      );
      await expect(extend(await vm())).rejects.toThrow("no longer running");
      await expect(
        extend(await vm(getConfiguredBayId(), null)),
      ).rejects.toThrow("no auto-stop");
      const expired = await vm(getConfiguredBayId(), inMinutes(10));
      await getPool().query(
        "UPDATE compute_vms SET expires_at=NOW() - INTERVAL '1 minute' WHERE id=$1",
        [expired.id],
      );
      await expect(extend(expired)).rejects.toThrow("no longer running");
    });
  });
  it("rejects an expired agent restart without changing durable state", async () => {
    const due = await vm();
    await enqueueScheduledComputeStops();
    const stopped = (await getComputeVmById(due.id))!;
    await expect(
      requestScheduledVmState({
        vm: stopped,
        desired_state: "running",
        actor_kind: "agent",
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow("owner approval");
    expect((await getComputeVmById(due.id))!.desired_state).toBe("stopped");
  });
  it("retains deadline on an early stop and persists explicit disable across owner restart", async () => {
    const running = await vm(
      getConfiguredBayId(),
      new Date(Date.now() + 3600000),
    );
    const operation = randomUUID();
    const stopped = await requestScheduledVmState({
      vm: running,
      desired_state: "stopped",
      actor_kind: "human",
      idempotency_key: operation,
    });
    expect(stopped.stop_at).toEqual(running.stop_at);
    expect(stopped.stop_generation).toBe((running.stop_generation ?? 0) + 1);
    const replay = await requestScheduledVmState({
      vm: running,
      desired_state: "stopped",
      actor_kind: "human",
      idempotency_key: operation,
    });
    expect(replay.stop_generation).toBe(stopped.stop_generation);
    const started = await requestScheduledVmState({
      vm: stopped,
      desired_state: "running",
      stop_after_minutes: null,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    expect(started.stop_at).toBeNull();
    expect(started.stop_after_minutes).toBeNull();
  });
  it("a new start resets the provision failure count in its own write; a replay or a repeated start does not", async () => {
    const failures = (count: number) => ({
      count,
      last_at: new Date().toISOString(),
      last_error: "Error: provider exploded",
    });
    const setFailures = async (id: string, count: number) =>
      await getPool().query(
        `UPDATE compute_vms SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{provision_failures}',$2::jsonb) WHERE id=$1`,
        [id, failures(count)],
      );
    const due = await vm();
    await enqueueScheduledComputeStops();
    await setFailures(due.id, 3);
    const stopped = (await getComputeVmById(due.id))!;
    const opts = {
      vm: stopped,
      desired_state: "running" as const,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    };
    const started = await requestScheduledVmState(opts);
    expect(started.desired_state).toBe("running");
    expect(started.metadata?.provision_failures).toBeUndefined();
    expect(started.metadata?.start_awaiting_ready).toBe(true);
    // (it became ready: the worker clears the mark)
    await getPool().query(
      `UPDATE compute_vms SET metadata=metadata - 'start_awaiting_ready' WHERE id=$1`,
      [due.id],
    );
    // later attempts fail again; a replay of the same start keeps the count
    await setFailures(due.id, 2);
    await requestScheduledVmState(opts);
    expect(
      (await getComputeVmById(due.id))!.metadata?.provision_failures?.count,
    ).toBe(2);
    // so does a further start of a VM that is already meant to run
    await requestScheduledVmState({
      ...opts,
      vm: (await getComputeVmById(due.id))!,
      idempotency_key: randomUUID(),
    });
    const repeated = (await getComputeVmById(due.id))!;
    expect(repeated.metadata?.provision_failures?.count).toBe(2);
    // and neither marks the start as awaiting readiness again
    expect(repeated.metadata?.start_awaiting_ready).toBeUndefined();
  });
  it("a conditional VM update applies only while its condition holds on the locked row", async () => {
    const running = await vm(getConfiguredBayId(), null);
    const stopIfRunning = (id: string) =>
      updateComputeVmIf(
        id,
        (row) => row.desired_state === "running",
        (row) => ({
          desired_state: "stopped",
          state: "stopping",
          error: "gave up",
          metadata: { ...(row.metadata ?? {}), marked: true },
        }),
      );
    const stopped = await stopIfRunning(running.id);
    expect(stopped.applied).toBe(true);
    expect(stopped.vm).toMatchObject({
      desired_state: "stopped",
      state: "stopping",
      error: "gave up",
      metadata: { marked: true },
    });
    const deleting = await vm(getConfiguredBayId(), null);
    await getPool().query(
      "UPDATE compute_vms SET desired_state='deleted', state='deleting' WHERE id=$1",
      [deleting.id],
    );
    const left = await stopIfRunning(deleting.id);
    expect(left.applied).toBe(false);
    expect(left.vm).toMatchObject({ desired_state: "deleted", error: null });
    expect(await getComputeVmById(deleting.id)).toMatchObject({
      desired_state: "deleted",
      state: "deleting",
      error: null,
    });
  });
  it("fences authorization against concurrent schedule changes", async () => {
    const running = await vm();
    await requestScheduledVmState({
      vm: running,
      desired_state: "running",
      stop_after_minutes: 30,
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    await expect(
      requestScheduledVmState({
        vm: running,
        desired_state: "running",
        stop_after_minutes: 60,
        actor_kind: "human",
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow("changed");
  });
  it("enforces a deadline in the real work handler by stopping, never deleting disks", async () => {
    const due = await vm();
    await getPool().query("UPDATE compute_vms SET metadata=$2 WHERE id=$1", [
      due.id,
      {
        billing: {
          stopped_rate: { hourly_cost_usd: "0.01", pricing_snapshot: {} },
        },
      },
    ]);
    await handleComputeWork({
      resource_kind: "vm",
      resource_id: due.id,
      action: "start",
    } as ComputeWorkRow);
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
    expect(deleteProviderComputeVm).not.toHaveBeenCalled();
    expect(await getComputeVmById(due.id)).toMatchObject({
      desired_state: "stopped",
      state: "stopped",
      boot_disk_id: "retained-disk",
      deleted_at: null,
    });
  });
  it("does not execute an old queued scheduled stop after owner renewal", async () => {
    const due = await vm();
    await enqueueScheduledComputeStops();
    const stopped = (await getComputeVmById(due.id))!;
    await requestScheduledVmState({
      vm: stopped,
      desired_state: "running",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    // An already-ready (and billed) provider makes reconciliation a no-op,
    // as in normal use.
    await getPool().query(
      "UPDATE compute_vms SET state='ready', ready_at=NOW(), public_ip='192.0.2.1', dns_state='ready', billing_state='running', metadata=$2 WHERE id=$1",
      [due.id, { runtime: { public_ip: "192.0.2.1" } }],
    );
    const work = (
      await getPool().query<ComputeWorkRow>(
        "SELECT * FROM compute_resource_work WHERE resource_id=$1 ORDER BY queue_order",
        [due.id],
      )
    ).rows[0];
    await handleComputeWork(work);
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(deleteProviderComputeVm).not.toHaveBeenCalled();
  });
  it("keeps a failed provider stop durable and retries without deletion", async () => {
    const due = await vm();
    await getPool().query("UPDATE compute_vms SET metadata=$2 WHERE id=$1", [
      due.id,
      {
        billing: {
          stopped_rate: { hourly_cost_usd: "0.01", pricing_snapshot: {} },
        },
      },
    ]);
    (stopProviderComputeVm as jest.Mock).mockRejectedValueOnce(
      new Error("provider unavailable"),
    );
    const work = {
      resource_kind: "vm",
      resource_id: due.id,
      action: "reconcile",
    } as ComputeWorkRow;
    await expect(handleComputeWork(work)).rejects.toThrow(
      "provider unavailable",
    );
    expect((await getComputeVmById(due.id))!.desired_state).toBe("stopped");
    await handleComputeWork(work);
    expect((await getComputeVmById(due.id))!.state).toBe("stopped");
    expect(deleteProviderComputeVm).not.toHaveBeenCalled();
  });
  postgresIt(
    "serializes duplicate starts without sliding the deadline or duplicating work",
    async () => {
      const due = await vm();
      await enqueueScheduledComputeStops();
      const stopped = (await getComputeVmById(due.id))!;
      const opts = {
        vm: stopped,
        desired_state: "running" as const,
        actor_kind: "human",
        idempotency_key: randomUUID(),
      };
      const [a, b] = await Promise.all([
        requestScheduledVmState(opts),
        requestScheduledVmState(opts),
      ]);
      expect(a.stop_at).toEqual(b.stop_at);
      expect(a.stop_generation).toBe(2);
      expect(
        (
          await getPool().query(
            "SELECT * FROM compute_resource_events WHERE idempotency_key=$1",
            [opts.idempotency_key],
          )
        ).rows,
      ).toHaveLength(1);
    },
  );
  postgresIt(
    "waits for an in-flight scheduled provider stop before approving a later generation",
    async () => {
      const due = await vm();
      await enqueueScheduledComputeStops();
      const stopped = (await getComputeVmById(due.id))!;
      const client = await getPool().connect();
      const key = scheduledStopLockKey(due.id);
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
      let finished = false;
      const start = requestScheduledVmState({
        vm: stopped,
        desired_state: "running",
        actor_kind: "human",
        idempotency_key: randomUUID(),
      }).then((result) => {
        finished = true;
        return result;
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(finished).toBe(false);
        expect(
          (
            await client.query(
              "SELECT stop_generation FROM compute_vms WHERE id=$1",
              [due.id],
            )
          ).rows[0].stop_generation,
        ).toBe(1);
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
        client.release();
      }
      expect((await start).stop_generation).toBe(2);
    },
  );
});
