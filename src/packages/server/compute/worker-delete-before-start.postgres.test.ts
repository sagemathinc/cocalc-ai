/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM whose owner deletes it while the worker is about to start it isn't
// started any more, and what the worker writes doesn't undo the delete. Real
// rows, work queue, leases and work handler; only the provider and the purchase
// ledger are faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { beginDelete, DELETE_REQUESTED } from "./contract";
import {
  claimComputeWork,
  enqueueComputeWork,
  getComputeVmById,
  updateComputeVmIf,
} from "./db";
import { refreshCourseVmForProvider } from "./funding/vm-funding";
import {
  deleteProviderComputeVm,
  inspectProviderComputeVm,
  setProviderComputeMachineType,
  setProviderComputePricing,
  startProviderComputeVm,
} from "./provider";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { runWithComputeWorkLease } from "./work-lease";
import { processComputeWorkWithLease } from "./worker";

// the provider's instance
let instance: "running" | "stopped" | "missing";
let pricing: "spot" | "on_demand";

jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: instance,
    instance:
      instance === "missing"
        ? undefined
        : {
            instance_id: "delete-start-instance",
            status: instance,
            public_ip: "192.0.2.9",
            metadata: { pricing_model: pricing },
          },
  })),
  probeProviderComputeSpot: jest.fn(async () => true),
  setProviderComputePricing: jest.fn(),
  startProviderComputeVm: jest.fn(),
  stopProviderComputeVm: jest.fn(async () => {
    instance = "stopped";
  }),
  deleteProviderComputeVm: jest.fn(async (_vm, gone) => {
    instance = "missing";
    await gone?.();
  }),
  setProviderComputeMachineType: jest.fn(),
  ensureProviderComputeSshAccess: jest.fn(async () => {}),
  ensureProviderComputePublicAddress: jest.fn(async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  })),
  ensureProviderComputePublicAddressAttached: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
}));
jest.mock("./funding/vm-funding", () => ({
  ...jest.requireActual("./funding/vm-funding"),
  refreshCourseVmForProvider: jest.fn(),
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
const setPricing = jest.mocked(setProviderComputePricing);
const setMachineType = jest.mocked(setProviderComputeMachineType);
const refreshFunding = jest.mocked(refreshCourseVmForProvider);
const startInstance = jest.mocked(startProviderComputeVm);

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30_000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  // (stops the instance, as at Google)
  setPricing.mockReset().mockImplementation(async (_vm, model) => {
    instance = "stopped";
    pricing = model;
  });
  setMachineType.mockReset().mockResolvedValue(undefined);
  refreshFunding.mockReset().mockResolvedValue(undefined);
  startInstance.mockReset().mockImplementation(async () => {
    instance = "running";
  });
  for (const table of [
    "compute_resource_work",
    "compute_resource_events",
    "compute_vms",
  ]) {
    await getPool().query(`DELETE FROM ${table}`);
  }
});

/** A VM that is to be Spot, with work queued for it. */
async function spotVm(
  action: "start" | "probe_spot",
  effective: "spot" | "on_demand",
): Promise<string> {
  const id = randomUUID();
  const ready = action === "probe_spot";
  instance = ready ? "running" : "stopped";
  pricing = effective;
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,allow_on_demand_fallback,instance_generation,state,desired_state,stop_generation,ready_at,billing_state,public_ip,spot_recovery_policy,spot_recovery_state,metadata)
     VALUES ($1::uuid,$2,$3,'delete-start',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','delete-start-instance','spot',$4,true,1,$5,'running',1,NOW() - interval '1 hour',$6,'192.0.2.9','{"max_restore_attempts_before_fallback":1}','{}',$7)`,
    [
      id,
      randomUUID(),
      getConfiguredBayId(),
      effective,
      ready ? "ready" : "starting",
      ready ? "running" : "stopped",
      {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate, spot: rate },
        },
      },
    ],
  );
  await enqueueComputeWork({
    resource_id: id,
    action,
    idempotency_key: randomUUID(),
  });
  return id;
}

/** What the API does when the owner deletes the VM. */
async function ownerDeletes(id: string) {
  await updateComputeVmIf(
    id,
    () => true,
    (row) => {
      const updates = beginDelete(row);
      return {
        ...updates,
        metadata: { ...updates.metadata, [DELETE_REQUESTED]: true },
      };
    },
  );
  await enqueueComputeWork({
    resource_id: id,
    action: "delete",
    idempotency_key: randomUUID(),
  });
}

const read = async (id: string) => (await getComputeVmById(id))!;

/** What the worker's loop does with the next work that is due. */
async function runNext(): Promise<string | undefined> {
  const worker_id = "delete-start-worker";
  const [row] = await claimComputeWork({ worker_id, limit: 1 });
  if (!row) return;
  await runWithComputeWorkLease(
    { id: row.id, worker_id, attempt: row.attempt },
    async () => await processComputeWorkWithLease(row, worker_id),
  );
  return row.action;
}

/** The work left the delete as the owner asked for it; then it is done. */
async function expectOnlyDeleted(id: string) {
  expect(await read(id)).toMatchObject({
    state: "deleting",
    desired_state: "deleted",
  });
  expect(deleteProviderComputeVm).not.toHaveBeenCalled();
  expect(await runNext()).toBe("delete");
  expect(await runNext()).toBeUndefined();
  expect(deleteProviderComputeVm).toHaveBeenCalledTimes(1);
  expect(await read(id)).toMatchObject({
    state: "deleted",
    desired_state: "deleted",
  });
}

it("starts a VM that nobody deletes", async () => {
  const id = await spotVm("start", "spot");
  expect(await runNext()).toBe("start");
  expect(startInstance).toHaveBeenCalledTimes(1);
  expect(await read(id)).toMatchObject({
    state: "ready",
    desired_state: "running",
  });
});

it("only ends a start that was queued before the delete", async () => {
  const id = await spotVm("start", "spot");
  await ownerDeletes(id);
  expect(await runNext()).toBe("start");
  expect(inspectProviderComputeVm).not.toHaveBeenCalled();
  expect(startInstance).not.toHaveBeenCalled();
  await expectOnlyDeleted(id);
});

it("doesn't start a VM that is deleted while it goes back to Spot", async () => {
  const id = await spotVm("probe_spot", "on_demand");
  setPricing.mockImplementation(async () => {
    instance = "stopped";
    await ownerDeletes(id);
  });
  expect(await runNext()).toBe("probe_spot");
  expect(setPricing).toHaveBeenCalledTimes(1);
  expect(startInstance).not.toHaveBeenCalled();
  await expectOnlyDeleted(id);
});

it("doesn't start a VM that is deleted while it falls back to Standard", async () => {
  const id = await spotVm("start", "spot");
  // (the start as Spot, which has no capacity)
  startInstance.mockRejectedValueOnce(Error("ZONE_RESOURCE_POOL_EXHAUSTED"));
  setPricing.mockImplementation(async () => await ownerDeletes(id));
  expect(await runNext()).toBe("start");
  expect(setPricing).toHaveBeenCalledTimes(1);
  expect(startInstance).toHaveBeenCalledTimes(1);
  await expectOnlyDeleted(id);
});

it("doesn't start a VM that is deleted while its start is prepared", async () => {
  const id = await spotVm("start", "spot");
  setMachineType.mockImplementation(async () => await ownerDeletes(id));
  expect(await runNext()).toBe("start");
  expect(setMachineType).toHaveBeenCalledTimes(1);
  expect(startInstance).not.toHaveBeenCalled();
  await expectOnlyDeleted(id);
});

it("doesn't start a VM that is deleted right before the start is sent", async () => {
  const id = await spotVm("start", "spot");
  // (once at the beginning, and once before it is sent)
  refreshFunding.mockResolvedValueOnce(undefined);
  refreshFunding.mockImplementationOnce(async () => await ownerDeletes(id));
  expect(await runNext()).toBe("start");
  expect(refreshFunding).toHaveBeenCalledTimes(2);
  expect(startInstance).not.toHaveBeenCalled();
  await expectOnlyDeleted(id);
});
