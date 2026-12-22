/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// An owner's funding-mode change reads the VM, waits for authorization,
// then writes. A stop that lands meanwhile (its give-up mark, its stop time,
// its pending settlement) must survive that write. Real database.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "@cocalc/server/compute/db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "@cocalc/server/compute/schema";
import type { ComputeVmRow } from "@cocalc/server/compute/types";

// runs once, while the owner's request waits for fresh authorization
let duringAuthorization: (() => Promise<void>) | undefined;

jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: async () => undefined,
  requireComputeOwnerFreshAuth: async () => {
    const inject = duringAuthorization;
    duringAuthorization = undefined;
    await inject?.();
  },
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  assertDedicatedHostAdmissionForAccount: async () => undefined,
}));

import { setVmFundingMode } from "./compute";

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  duringAuthorization = undefined;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});

async function stoppingVm(): Promise<ComputeVmRow> {
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,on_demand_hourly_price,instance_generation,state,desired_state,stop_generation,metadata)
     VALUES ($1::uuid,$2,$3,'race-test',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','race-test-instance','on_demand','on_demand','0.05',1,'stopping','stopped',2,$4) RETURNING *`,
    [
      randomUUID(),
      randomUUID(),
      getConfiguredBayId(),
      {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate },
        },
      },
    ],
  );
  return rows[0];
}

postgresIt(
  "a funding-mode change keeps what a stop wrote while it waited",
  async () => {
    const vm = await stoppingVm();
    const stopWrote = {
      count: 3,
      last_at: "2026-12-12T00:00:00.000Z",
      stop_requested: true,
      stopped_at: "2026-12-12T00:00:30.000Z",
    };
    duringAuthorization = async () => {
      await getPool().query(
        `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{provision_failures}',$2::jsonb) WHERE id=$1`,
        [vm.id, stopWrote],
      );
    };
    await setVmFundingMode({
      account_id: vm.owner_account_id,
      id_or_name: vm.id,
      funding_mode: "account-postpaid",
      idempotency_key: randomUUID(),
    } as any);
    const after = (await getComputeVmById(vm.id))!;
    expect(after.metadata?.billing?.pending_funding_mode).toBe(
      "account-postpaid",
    );
    expect(after.metadata?.provision_failures).toEqual(stopWrote);
    // and the other billing keys too
    expect(after.metadata?.billing?.stopped_rate).toEqual(rate);
  },
);
