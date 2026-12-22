/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A failed attempt counts only toward the start it belongs to: an owner's
// stop and new start that land after the attempt failed, and before its
// failure is recorded, never inherit it. Real work handler, real owner
// requests and real database writes; only the provider is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "./db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { requestScheduledVmState } from "./scheduled-stop";
import type { ComputeVmRow, ComputeWorkRow } from "./types";
import { handleComputeWork, PROVISION_FAILURE_LIMIT } from "./worker";
import { stopProviderComputeVm } from "./provider";

// runs once, just before the attempt's failure is recorded
let beforeFailureIsRecorded: (() => Promise<void>) | undefined;

jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  return {
    ...actual,
    updateComputeVmIf: async (...args: any[]) => {
      const inject = beforeFailureIsRecorded;
      beforeFailureIsRecorded = undefined;
      await inject?.();
      return await actual.updateComputeVmIf(...args);
    },
  };
});
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: "missing",
    instance: undefined,
  })),
  ensureProviderComputePublicAddress: jest.fn(async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  })),
  createProviderComputeVm: jest.fn(async () => {
    throw new Error("provider exploded");
  }),
  // every create failed before the provider made an instance
  findProviderComputeInstanceIdByName: jest.fn(async () => undefined),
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

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  beforeFailureIsRecorded = undefined;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});

// A GCP VM being brought up, one failure short of the limit.
async function failingVm(): Promise<ComputeVmRow> {
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_after_minutes,stop_generation,metadata)
     VALUES ($1::uuid,$2,$3,'race-test',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','race-test-instance','on_demand','on_demand',1,'failed','running',NULL,1,$4) RETURNING *`,
    [
      randomUUID(),
      randomUUID(),
      getConfiguredBayId(),
      {
        billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT - 1,
          last_at: new Date(Date.now() - 3_600_000).toISOString(),
          last_error: "Error: provider exploded",
        },
      },
    ],
  );
  return rows[0];
}

const work = (vm: ComputeVmRow, action: string) =>
  handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action,
    idempotency_key: `${action}-${randomUUID()}`,
  } as ComputeWorkRow);

async function ownerRequests(id: string, desired: "running" | "stopped") {
  await requestScheduledVmState({
    vm: (await getComputeVmById(id))!,
    desired_state: desired,
    actor_kind: "human",
    idempotency_key: randomUUID(),
  });
}

postgresIt(
  "an owner's stop and new start before the failure is recorded do not inherit it",
  async () => {
    const vm = await failingVm();
    // the attempt fails (its last allowed one, judged from the count it
    // read); the owner stops and starts again before it is recorded
    beforeFailureIsRecorded = async () => {
      await ownerRequests(vm.id, "stopped");
      await ownerRequests(vm.id, "running");
    };
    await expect(work(vm, "provision")).rejects.toThrow("provider exploded");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({
      desired_state: "running",
      stop_generation: 3,
      error: null,
    });
    expect(after.metadata?.provision_failures).toBeUndefined();
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
  },
);

postgresIt(
  "(control) without an owner request, the same failure gives up",
  async () => {
    const vm = await failingVm();
    await work(vm, "provision");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({
      desired_state: "stopped",
      state: "stopped",
      stop_generation: 1,
      error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: provider exploded`,
    });
    expect(after.metadata?.provision_failures).toBeUndefined();
  },
);
