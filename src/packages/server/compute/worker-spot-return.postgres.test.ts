/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A Spot VM that fell back to Standard goes back to Spot once the provider has
// capacity: only while it is meant to run and its owner still wants Spot, and
// with one look for capacity per interval. Real rows, work queue, leases and
// work handler; only the provider and the purchase ledger are faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  claimComputeWork,
  enqueueComputeReconciliation,
  getComputeVmById,
} from "./db";
import {
  probeProviderComputeSpot,
  setProviderComputePricing,
  startProviderComputeVm,
} from "./provider";
import { requestScheduledVmState } from "./scheduled-stop";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import type { ComputeVmRow } from "./types";
import { runWithComputeWorkLease } from "./work-lease";
import { processComputeWorkWithLease } from "./worker";

// the provider's instance
let instance: "running" | "stopped";
let pricing: "spot" | "on_demand";

jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: instance,
    instance: {
      instance_id: "spot-return-instance",
      status: instance,
      public_ip: "192.0.2.9",
      metadata: { pricing_model: pricing },
    },
  })),
  probeProviderComputeSpot: jest.fn(),
  // (stops the instance, as at Google)
  setProviderComputePricing: jest.fn(async (_vm, model) => {
    instance = "stopped";
    pricing = model;
  }),
  startProviderComputeVm: jest.fn(async () => {
    instance = "running";
  }),
  stopProviderComputeVm: jest.fn(async () => {
    instance = "stopped";
  }),
  setProviderComputeMachineType: jest.fn(async () => {}),
  ensureProviderComputeSshAccess: jest.fn(async () => {}),
  ensureProviderComputePublicAddress: jest.fn(async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  })),
  ensureProviderComputePublicAddressAttached: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
}));
// the readiness check passes
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => undefined,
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

const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };
const look = jest.mocked(probeProviderComputeSpot);

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30_000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  look.mockReset();
  instance = "running";
  pricing = "on_demand";
  for (const table of [
    "compute_resource_work",
    "compute_resource_events",
    "compute_vms",
  ]) {
    await getPool().query(`DELETE FROM ${table}`);
  }
});

/** A running VM that is to be Spot and fell back to Standard. */
async function fallenBackVm(): Promise<string> {
  const { rows } = await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_generation,ready_at,billing_state,public_ip,spot_recovery_policy,spot_recovery_state,metadata)
     VALUES ($1::uuid,$2,$3,'spot-return',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','spot-return-instance','spot','on_demand',1,'ready','running',1,NOW() - interval '1 hour','running','192.0.2.9','{"spot_probe_interval_minutes":10}','{"phase":"running_standard_fallback"}',$4) RETURNING id`,
    [
      randomUUID(),
      randomUUID(),
      getConfiguredBayId(),
      {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate, spot: rate },
        },
      },
    ],
  );
  return rows[0].id;
}

const read = async (id: string) => (await getComputeVmById(id))!;

/** What the worker's loop does with work that is due: at most `limit` of it. */
async function runWork(limit = 20): Promise<string[]> {
  const worker_id = "spot-return-worker";
  const actions: string[] = [];
  while (actions.length < limit) {
    const [row] = await claimComputeWork({ worker_id, limit: 1 });
    if (!row) return actions;
    actions.push(row.action);
    await runWithComputeWorkLease(
      { id: row.id, worker_id, attempt: row.attempt },
      async () => await processComputeWorkWithLease(row, worker_id),
    );
  }
  return actions;
}

/** The worker's periodic pass, and all work that comes of it. */
async function pass(): Promise<string[]> {
  await enqueueComputeReconciliation();
  return await runWork();
}

const ownerStops = async (id: string) =>
  await requestScheduledVmState({
    vm: await read(id),
    desired_state: "stopped",
    actor_kind: "human",
    idempotency_key: randomUUID(),
  });

const probesQueued = async (id: string) =>
  (
    await getPool().query(
      "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND action='probe_spot' AND state='queued'",
      [id],
    )
  ).rows.length;

/** It is as the owner left it: nothing was changed or started. */
async function expectUntouched(id: string, expected: Partial<ComputeVmRow>) {
  expect(await read(id)).toMatchObject({
    effective_pricing_model: "on_demand",
    ...expected,
  });
  expect(pricing).toBe("on_demand");
  expect(setProviderComputePricing).not.toHaveBeenCalled();
  expect(startProviderComputeVm).not.toHaveBeenCalled();
}

it("goes back to Spot when there is capacity", async () => {
  const id = await fallenBackVm();
  look.mockResolvedValue(true);
  expect(await pass()).toEqual(["reconcile", "probe_spot"]);
  expect(look).toHaveBeenCalledTimes(1);
  expect(setProviderComputePricing).toHaveBeenCalledTimes(1);
  expect(startProviderComputeVm).toHaveBeenCalledTimes(1);
  expect([instance, pricing]).toEqual(["running", "spot"]);
  expect(await read(id)).toMatchObject({
    state: "ready",
    desired_state: "running",
    desired_pricing_model: "spot",
    effective_pricing_model: "spot",
    spot_recovery_state: { last_probe_result: "success" },
  });
  // and there is nothing left to look for
  await pass();
  expect(look).toHaveBeenCalledTimes(1);
});

it("doesn't look for a VM that its owner stopped before the look", async () => {
  const id = await fallenBackVm();
  look.mockResolvedValue(true);
  await enqueueComputeReconciliation();
  expect(await runWork(1)).toEqual(["reconcile"]);
  expect(await probesQueued(id)).toBe(1);
  await ownerStops(id);
  expect(await runWork()).toEqual(["probe_spot", "reconcile"]);
  expect(look).not.toHaveBeenCalled();
  expect(instance).toBe("stopped");
  await expectUntouched(id, { state: "stopped", desired_state: "stopped" });
});

it("neither changes nor starts a VM that its owner stops during the look", async () => {
  const id = await fallenBackVm();
  look.mockImplementation(async () => {
    await ownerStops(id);
    return true;
  });
  expect(await pass()).toEqual(["reconcile", "probe_spot", "reconcile"]);
  expect(look).toHaveBeenCalledTimes(1);
  expect(instance).toBe("stopped");
  await expectUntouched(id, { state: "stopped", desired_state: "stopped" });
});

it.each([true, false])(
  "leaves a VM Standard that becomes so during the look (capacity: %s)",
  async (capacity) => {
    const id = await fallenBackVm();
    look.mockImplementation(async () => {
      // what the owner's change writes
      await getPool().query(
        `UPDATE compute_vms SET desired_pricing_model='on_demand',
                effective_pricing_model='on_demand',
                spot_recovery_state='{"phase":"idle"}' WHERE id=$1`,
        [id],
      );
      return capacity;
    });
    expect(await pass()).toEqual(["reconcile", "probe_spot"]);
    expect(look).toHaveBeenCalledTimes(1);
    await expectUntouched(id, {
      state: "ready",
      desired_pricing_model: "on_demand",
    });
    expect((await read(id)).spot_recovery_state).toEqual({ phase: "idle" });
    await pass();
    expect(look).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["finds no capacity", async () => false],
  [
    "fails",
    async () => {
      throw Error("the provider doesn't answer");
    },
  ],
])("after a look that %s, the next is an interval later", async (_, result) => {
  const id = await fallenBackVm();
  look.mockImplementation(result);
  for (const looks of [1, 2]) {
    for (let n = 0; n < 4; n += 1) await pass();
    expect(look).toHaveBeenCalledTimes(looks);
    // none waits in the queue either: the pass that finds it due queues it
    expect(await probesQueued(id)).toBe(0);
    await expectUntouched(id, { state: "ready", desired_state: "running" });
    // 9 of the 10 minutes later it isn't due yet
    await lookedAgo(id, 9);
    await pass();
    expect(look).toHaveBeenCalledTimes(looks);
    await lookedAgo(id, 11);
  }
});

it("doesn't look again for work whose worker was lost after its look began", async () => {
  const id = await fallenBackVm();
  // (longer than the 10 minutes after which another worker takes the work)
  await getPool().query(
    `UPDATE compute_vms SET spot_recovery_policy='{"spot_probe_interval_minutes":30}' WHERE id=$1`,
    [id],
  );
  look.mockResolvedValue(true);
  await enqueueComputeReconciliation();
  expect(await runWork(1)).toEqual(["reconcile"]);
  // a worker takes the look, records it, and is lost
  const [taken] = await claimComputeWork({ worker_id: "lost", limit: 1 });
  expect(taken.action).toBe("probe_spot");
  await lookedAgo(id, 11);
  await getPool().query(
    "UPDATE compute_resource_work SET locked_at=NOW() - interval '11 minutes' WHERE id=$1",
    [taken.id],
  );
  expect(await runWork()).toEqual(["probe_spot"]);
  expect(look).not.toHaveBeenCalled();
  await expectUntouched(id, { state: "ready", desired_state: "running" });
});

it("starts it as Spot later, without another look, if the start finds no capacity", async () => {
  const id = await fallenBackVm();
  look.mockResolvedValue(true);
  jest
    .mocked(startProviderComputeVm)
    .mockRejectedValueOnce(Error("ZONE_RESOURCE_POOL_EXHAUSTED"));
  expect(await pass()).toEqual(["reconcile", "probe_spot"]);
  expect(await read(id)).toMatchObject({
    state: "recovering",
    effective_pricing_model: "spot",
  });
  // the same work is tried again, and has nothing to do any more
  await waitIsOver(id);
  expect(await runWork()).toEqual(["probe_spot"]);
  expect(startProviderComputeVm).toHaveBeenCalledTimes(1);
  // the next pass has it started
  expect(await pass()).toEqual(["reconcile"]);
  await waitIsOver(id);
  expect(await runWork()).toEqual(["start"]);
  expect(startProviderComputeVm).toHaveBeenCalledTimes(2);
  expect([instance, pricing]).toEqual(["running", "spot"]);
  expect(await read(id)).toMatchObject({
    state: "ready",
    effective_pricing_model: "spot",
  });
  expect(look).toHaveBeenCalledTimes(1);
});

/** Work that waits, and the VM's next try, are due now. */
async function waitIsOver(id: string) {
  await getPool().query(
    "UPDATE compute_resource_work SET not_before=NOW() WHERE resource_id=$1 AND state='queued'",
    [id],
  );
  await getPool().query(
    "UPDATE compute_vms SET spot_recovery_state=spot_recovery_state - 'next_retry_at' WHERE id=$1",
    [id],
  );
}

async function lookedAgo(id: string, minutes: number) {
  await getPool().query(
    `UPDATE compute_vms SET spot_recovery_state=spot_recovery_state ||
            jsonb_build_object('last_probe_at', $2::text) WHERE id=$1`,
    [id, new Date(Date.now() - minutes * 60_000).toISOString()],
  );
}
