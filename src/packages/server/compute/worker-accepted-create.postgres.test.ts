/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The write of the id a provider assigned to an accepted create, against the
// real database: it is made even after the work lease was lost (fenced on
// the VM's generation and previous id instead), and the lease loss is then
// rethrown; it never writes into a newer generation, or over an id recorded
// since the create was sent; a lock conflict is retried in place. Real work
// handler, work queue and VM rows; only the provider is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  claimComputeWork,
  enqueueComputeReconciliation,
  enqueueComputeWork,
  getComputeVmById,
  listComputeVmsWithQueuedAlerts,
} from "./db";
import { ensureComputeWorkQueueSchema } from "./schema";
import type { ComputeVmRow, ComputeWorkRow } from "./types";
import { handleComputeWork } from "./worker";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "./work-lease";

const NEW_ID = "provider-assigned-id";
const READINESS_ERROR = "SSH readiness timed out";
// runs inside the provider's create, after it made the instance
let duringCreate: ((vm: ComputeVmRow) => Promise<void>) | undefined;
// the next writes of the id the create returned fail with a lock conflict
let idWriteConflicts = 0;

jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  return {
    ...actual,
    updateComputeVmIf: async (
      id: string,
      applies: (vm: any) => boolean,
      updates: (vm: any) => any,
    ) =>
      await actual.updateComputeVmIf(id, applies, (row: any) => {
        const patch = updates(row);
        if (
          idWriteConflicts > 0 &&
          patch.metadata?.provider_create?.resolved_by === "create"
        ) {
          idWriteConflicts -= 1;
          throw Object.assign(new Error("deadlock detected"), {
            code: "40P01",
          });
        }
        return patch;
      }),
  };
});
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  createProviderComputeVm: jest.fn(
    async (
      vm: ComputeVmRow,
      _volume: unknown,
      opts?: {
        beforeSend?: (sent: { account?: string }) => Promise<void>;
      },
    ) => {
      await opts?.beforeSend?.({ account: "project-1" });
      await duringCreate?.(vm);
      return { instance_id: NEW_ID, public_ip: "192.0.2.9" };
    },
  ),
  findProviderComputeInstanceIdByName: jest.fn(async () => NEW_ID),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: "missing",
    instance: undefined,
  })),
  stopProviderComputeVm: jest.fn(async () => {}),
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => {
    throw new Error(READINESS_ERROR);
  },
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
}));

const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  duringCreate = undefined;
  idWriteConflicts = 0;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});

// A Nebius VM before its first create: its id is provisional (its name).
async function newVm(): Promise<ComputeVmRow> {
  const id = randomUUID();
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,metadata)
     VALUES ($1::uuid,$2,$3,'accepted-create',$1::uuid::text || '.example',2,'account-prepaid','nebius','eu-north1','cpu-d3','box-instance','on_demand','on_demand',1,'starting','running',$4) RETURNING *`,
    [
      id,
      randomUUID(),
      getConfiguredBayId(),
      {
        provider_instance_name: "box-instance",
        machine: { cpu: 2, ram_gb: 8 },
        billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
      },
    ],
  );
  return rows[0];
}

const work = (vm: ComputeVmRow) =>
  handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action: "provision",
    idempotency_key: `provision-${randomUUID()}`,
  } as ComputeWorkRow);

it("a lost work lease: the id is saved, and the work is rejected with nothing further", async () => {
  const vm = await newVm();
  await enqueueComputeWork({
    resource_id: vm.id,
    action: "provision",
    idempotency_key: "provision-1",
  });
  const [row] = await claimComputeWork({ worker_id: "worker-1", limit: 1 });
  // another worker reclaims the work while the provider creates the instance
  duringCreate = async () => {
    await getPool().query(
      "UPDATE compute_resource_work SET locked_by='worker-2', attempt=attempt+1 WHERE id=$1",
      [row.id],
    );
  };
  const failed = runWithComputeWorkLease(
    { id: row.id, worker_id: "worker-1", attempt: row.attempt },
    () => handleComputeWork(row),
  );
  await expect(failed).rejects.toBeInstanceOf(ComputeWorkLeaseLostError);
  const after = (await getComputeVmById(vm.id))!;
  expect(after.provider_instance_id).toBe(NEW_ID);
  expect(after.metadata.provider_create).toMatchObject({
    generation: 1,
    state: "confirmed",
    instance_id: NEW_ID,
    prior_instance_id: "box-instance",
  });
  // nothing after the id: not starting, no failure counted
  expect(after.state).toBe("provisioning");
  expect(after.metadata.provision_failures).toBeUndefined();
  expect(after.metadata.runtime).toBeUndefined();
});

it("a newer generation by the time the provider answers: nothing is written into it", async () => {
  const vm = await newVm();
  // (the newer generation has no instance id of its own yet)
  duringCreate = async () => {
    await getPool().query(
      "UPDATE compute_vms SET instance_generation=instance_generation+1 WHERE id=$1",
      [vm.id],
    );
  };
  await expect(work(vm)).rejects.toThrow("was not recorded");
  const after = (await getComputeVmById(vm.id))!;
  expect(after.instance_generation).toBe(2);
  expect(after.provider_instance_id).toBe("box-instance");
  // the create's mark is left pending (for generation 1, not the current)
  expect(after.metadata.provider_create).toMatchObject({
    generation: 1,
    state: "pending",
  });
});

it("an id recorded since the create was sent is not overwritten", async () => {
  const vm = await newVm();
  duringCreate = async () => {
    await getPool().query(
      "UPDATE compute_vms SET provider_instance_id='recorded-since' WHERE id=$1",
      [vm.id],
    );
  };
  await expect(work(vm)).rejects.toThrow("was not recorded");
  const after = (await getComputeVmById(vm.id))!;
  expect(after.provider_instance_id).toBe("recorded-since");
});

it("a lock conflict on the id write is retried in place, and the attempt goes on", async () => {
  const vm = await newVm();
  idWriteConflicts = 2;
  await expect(work(vm)).rejects.toThrow(READINESS_ERROR);
  expect(idWriteConflicts).toBe(0);
  const after = (await getComputeVmById(vm.id))!;
  expect(after.provider_instance_id).toBe(NEW_ID);
  expect(after.metadata.provider_create).toMatchObject({
    state: "confirmed",
    resolved_by: "create",
  });
  // the attempt went on past the id (its readiness check failed, counted)
  expect(after.metadata.provision_failures.count).toBe(1);
});

it("the periodic scan still reconciles a stopped Nebius VM with a running charge", async () => {
  const stopped = async (billing: string) => {
    const vm = await newVm();
    await getPool().query(
      "UPDATE compute_vms SET desired_state='stopped', state='stopped', billing_state=$2 WHERE id=$1",
      [vm.id, billing],
    );
    return vm.id;
  };
  const settled = await stopped("stopped");
  const charged = await stopped("running");
  await enqueueComputeReconciliation();
  const { rows } = await getPool().query<{ resource_id: string }>(
    "SELECT resource_id FROM compute_resource_work WHERE action='reconcile'",
  );
  const queued = rows.map(({ resource_id }) => resource_id);
  expect(queued).toContain(charged);
  expect(queued).not.toContain(settled);
});

it("queued alerts are found on any VM, a deleted one included", async () => {
  const queue = `{"pending_alerts":[{"key":"k","subject":"s","body":"b","queued_at":"2026-12-12T00:00:00Z"}]}`;
  const live = await newVm();
  const deleted = await newVm();
  const quiet = await newVm();
  await getPool().query(
    "UPDATE compute_vms SET metadata=metadata || $2::jsonb WHERE id=$1",
    [live.id, queue],
  );
  await getPool().query(
    "UPDATE compute_vms SET metadata=metadata || $2::jsonb, state='deleted', desired_state='deleted', deleted_at=NOW() WHERE id=$1",
    [deleted.id, queue],
  );
  const ids = (await listComputeVmsWithQueuedAlerts()).map(({ id }) => id);
  expect(ids.sort()).toEqual([live.id, deleted.id].sort());
  expect(ids).not.toContain(quiet.id);
});
