/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A lock conflict on a VM write during a funding transition or a stop fails
// that work, as on main: it is not retried as a whole, so it can't replay
// after a newer intent (a delete, a start). Runs the real compute worker
// (its queue, leases and retries) on a real database; the provider and the
// purchase ledger are faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { enqueueComputeWork, getComputeVmById } from "./db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { requestScheduledVmState } from "./scheduled-stop";
import type { ComputeVmRow } from "./types";
import { startComputeVmWorker } from "./worker";
import {
  inspectProviderComputeVm,
  startProviderComputeVm,
  stopProviderComputeVm,
} from "./provider";
import {
  closeDedicatedHostPurchaseSessionForAccount,
  reconcileDedicatedHostPurchaseSessionForAccount,
} from "@cocalc/server/project-host/spend";

// the next conditional VM write for which this returns true fails with a
// lock conflict (`code`: a serialization failure, 40001, or a deadlock,
// 40P01), once `after` (an owner's newer intent) has completed: awaited
// in the conflicting write itself, before it fails, so the newer intent has
// always landed when the work fails
let conflictOn:
  | {
      code: string;
      matches: (patch: any) => boolean;
      after?: () => Promise<unknown>;
    }
  | undefined;

jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  return {
    ...actual,
    updateComputeVmIf: async (
      id: string,
      applies: (vm: any) => boolean,
      updates: (vm: any) => any,
    ) => {
      if (conflictOn) {
        const row = await actual.getComputeVmById(id);
        if (row && applies(row) && conflictOn.matches(updates(row))) {
          const { after, code } = conflictOn;
          conflictOn = undefined;
          await after?.();
          throw Object.assign(new Error(`lock conflict ${code}`), { code });
        }
      }
      return await actual.updateComputeVmIf(id, applies, updates);
    },
  };
});
let instance: "running" | "stopped" = "running";
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: instance,
    instance: {
      instance_id: "replay-instance",
      status: instance,
      public_ip: "192.0.2.9",
    },
  })),
  listProviderComputeInventory: jest.fn(async () => []),
  stopProviderComputeVm: jest.fn(async () => {
    instance = "stopped";
  }),
  startProviderComputeVm: jest.fn(async () => {
    instance = "running";
  }),
  deleteProviderComputeVm: jest.fn(async () => {}),
  detachNebiusComputeVmForIntentionalStop: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
  ensureProviderComputePublicAddress: jest.fn(async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  })),
  ensureProviderComputePublicAddressAttached: jest.fn(async () => {}),
  setProviderComputeMachineType: jest.fn(async () => {}),
}));
// the readiness check fails, unless set
let sshReady = false;
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => {
    if (!sshReady) throw new Error("SSH readiness timed out");
  },
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: jest.fn(async () => {}),
  ensureUnproxiedAddressDns: jest.fn(async () => ({ record_id: "dns-1" })),
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
  closeDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
}));

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  conflictOn = undefined;
  sshReady = false;
  instance = "running";
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});

async function insertVm(fields: Record<string, any>): Promise<ComputeVmRow> {
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_generation,ready_at,billing_state,public_ip,metadata)
     VALUES ($1::uuid,$2,$3,'replay-test',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','replay-instance','on_demand','on_demand',1,$4,$5,1,NOW() - interval '1 hour',$6,$8,$7) RETURNING *`,
    [
      randomUUID(),
      randomUUID(),
      getConfiguredBayId(),
      fields.state,
      fields.desired_state,
      fields.billing_state,
      {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate },
          ...(fields.billing ?? {}),
        },
      },
      fields.public_ip ?? null,
    ],
  );
  return rows[0];
}

// runs the real worker until `done` (or 60 s, generous: a shared test
// database's commits can stall for seconds), then lets any retry it queued
// come due, and stops it
async function runWorker(done: () => Promise<boolean>, settleMs: number) {
  const stop = startComputeVmWorker({ interval_ms: 100, concurrency: 2 });
  try {
    for (let i = 0; i < 600 && !(await done()); i += 1) await sleep(100);
    await sleep(settleMs);
  } finally {
    stop();
    await sleep(500);
  }
}

// the states of a VM's work for `action`, in queue order
async function workStates(id: string, action: string) {
  const { rows } = await getPool().query(
    "SELECT state FROM compute_resource_work WHERE resource_id=$1 AND action=$2 ORDER BY queue_order",
    [id, action],
  );
  return rows.map((r) => r.state);
}

// a failure handled as retryable (the whole work to be retried): recorded
// even when the retry's queue row is not inserted because the same action
// is already queued (e.g. the owner's own reconcile)
async function retryingEvents(id: string) {
  const { rows } = await getPool().query(
    "SELECT action FROM compute_resource_events WHERE resource_id=$1 AND status='retrying'",
    [id],
  );
  return rows.map((r) => r.action);
}

// any work queued again as a whole after a failure
async function retriesQueued(id: string) {
  const { rows } = await getPool().query(
    "SELECT action FROM compute_resource_work WHERE resource_id=$1 AND idempotency_key LIKE 'retry:%'",
    [id],
  );
  return rows.map((r) => r.action);
}

const LOCK_CONFLICTS = ["40001", "40P01"];

describe.each(LOCK_CONFLICTS)("a lock conflict (%s)", (code) => {
  postgresIt(
    "in a funding transition's write is not replayed after an owner delete",
    async () => {
      const vm = await insertVm({
        state: "stopped",
        desired_state: "stopped",
        billing_state: "stopped",
        billing: { pending_funding_mode: "account-postpaid" },
      });
      // the transition's own write conflicts; then the owner deletes the VM
      conflictOn = {
        code,
        matches: (patch) => patch?.funding_mode === "account-postpaid",
        after: () =>
          (async () => {
            await getPool().query(
              "UPDATE compute_vms SET desired_state='deleted', state='deleting' WHERE id=$1",
              [vm.id],
            );
            await enqueueComputeWork({
              resource_id: vm.id,
              action: "delete",
              idempotency_key: `owner-delete:${vm.id}`,
            });
          })(),
      };
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "funding_transition",
        idempotency_key: `funding:${vm.id}`,
        payload: { funding_mode: "account-postpaid" },
      });
      await runWorker(
        async () => (await getComputeVmById(vm.id))?.state === "deleted",
        4_000, // a whole-work retry would be due after 2-10 s
      );
      expect(conflictOn).toBeUndefined(); // the conflict happened
      expect((await getComputeVmById(vm.id))!.state).toBe("deleted");
      // no purchase was opened for the deleted VM by a replayed transition
      expect(
        jest.mocked(reconcileDedicatedHostPurchaseSessionForAccount),
      ).not.toHaveBeenCalled();
      expect(await workStates(vm.id, "funding_transition")).toEqual(["failed"]);
      expect(await retriesQueued(vm.id)).toEqual([]);
      expect(await retryingEvents(vm.id)).toEqual([]);
      expect(
        jest.mocked(closeDedicatedHostPurchaseSessionForAccount),
      ).toHaveBeenCalled();
    },
    90_000,
  );

  postgresIt(
    "in a stop's final write is not replayed after an owner's newer start",
    async () => {
      const vm = await insertVm({
        state: "ready",
        desired_state: "stopped",
        billing_state: "running",
      });
      // the stop's final write conflicts; then the owner starts the VM again
      conflictOn = {
        code,
        matches: (patch) =>
          "stopped_at" in (patch ?? {}) && patch?.state !== undefined,
        after: () =>
          requestScheduledVmState({
            vm: vm,
            desired_state: "running",
            actor_kind: "human",
            idempotency_key: randomUUID(),
          }),
      };
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "stop",
        idempotency_key: `billing-stop:${vm.id}`,
      });
      await runWorker(
        async () =>
          jest.mocked(startProviderComputeVm).mock.calls.length > 0 &&
          instance === "running",
        4_000,
      );
      expect(conflictOn).toBeUndefined(); // the conflict happened
      const after = (await getComputeVmById(vm.id))!;
      expect(after.desired_state).toBe("running");
      expect(jest.mocked(startProviderComputeVm)).toHaveBeenCalled();
      // the stop ran once, and ended failed: it was not queued again, so
      // could not be replayed over the newer run
      expect(jest.mocked(stopProviderComputeVm)).toHaveBeenCalledTimes(1);
      expect(await workStates(vm.id, "stop")).toEqual(["failed"]);
      expect(await retriesQueued(vm.id)).toEqual([]);
      expect(await retryingEvents(vm.id)).toEqual([]);
      expect(instance).toBe("running");
      expect(jest.mocked(inspectProviderComputeVm)).toHaveBeenCalled();
    },
    90_000,
  );

  postgresIt(
    "in a ready write is not replayed after an owner's stop",
    async () => {
      sshReady = true;
      const vm = await insertVm({
        state: "starting",
        desired_state: "running",
        billing_state: "running",
        public_ip: "192.0.2.9",
      });
      // the ready write conflicts; then the owner stops the VM
      conflictOn = {
        code,
        matches: (patch) => patch?.state === "ready",
        after: () =>
          requestScheduledVmState({
            vm: vm,
            desired_state: "stopped",
            actor_kind: "human",
            idempotency_key: randomUUID(),
          }),
      };
      await enqueueComputeWork({
        resource_id: vm.id,
        action: "reconcile",
        idempotency_key: `reconcile:${vm.id}`,
      });
      await runWorker(async () => instance === "stopped", 4_000);
      expect(conflictOn).toBeUndefined(); // the conflict happened
      const after = (await getComputeVmById(vm.id))!;
      expect(after).toMatchObject({
        desired_state: "stopped",
        state: "stopped",
      });
      // never marked ready (its ready time is the earlier run's)
      expect(after.ready_at!.valueOf()).toBe(vm.ready_at!.valueOf());
      expect(jest.mocked(stopProviderComputeVm)).toHaveBeenCalledTimes(1);
      // the conflicted reconcile ended failed, and was not queued again;
      // the owner's stop then ran as its own reconcile
      expect((await workStates(vm.id, "reconcile"))[0]).toBe("failed");
      expect(await retriesQueued(vm.id)).toEqual([]);
      expect(await retryingEvents(vm.id)).toEqual([]);
    },
    90_000,
  );
});
