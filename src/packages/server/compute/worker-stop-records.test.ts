/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a stop and a delete leave in the database: which projects still have
// an entry for a deleted VM in their SSH config, and until when a site-funded
// run is recorded. Real queries; only the provider, the projects and the
// customers' purchases are faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  getComputeVmById,
  updateComputeVm,
  insertComputeInstance,
  listDeletedVmsWithProjectSshConfig,
} from "./db";
import {
  grantComputeVmProjectAccess,
  listComputeVmProjectAccess,
} from "./project-access";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import type { ComputeVmRow } from "./types";
import {
  enforceComputeVmFunding,
  handleComputeWork,
  removeSshConfigOfDeletedVms,
} from "./worker";

const asked: { project_id: string; enabled: boolean }[] = [];
let askProject: (project_id: string) => Promise<void> = async () => {};
jest.mock("@cocalc/server/projects/managed-vm-ssh-config", () => ({
  syncManagedVmProjectSshConfig: async (opts: any) => {
    asked.push({ project_id: opts.project_id, enabled: opts.enabled });
    await askProject(opts.project_id);
    return { alias: opts.vm_name, changed: true, stopped: opts.stopped };
  },
}));
let providerStopped: number | undefined;
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  stopProviderComputeVm: async () => {
    providerStopped = Date.now();
  },
  deleteProviderComputeVm: async () => {},
  inspectProviderComputeVm: async () => {
    providerStopped = Date.now();
    return { status: "stopped" };
  },
  detachNebiusComputeVmForIntentionalStop: async () => {},
  releaseProviderComputePublicAddress: async () => {},
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  closeDedicatedHostPurchaseSessionForAccount: async () => {},
}));

const MINUTE = 60_000;
const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };

async function insertVm(overrides: Partial<ComputeVmRow> = {}) {
  const id = randomUUID();
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,ready_at,billing_state,billing_updated_at,metadata,created_at,updated_at)
     VALUES ($1,$2,$3,'box',$4,2,$5,'gcp','us-west1','us-west1-a','e2-small','i-1','on_demand','on_demand',1,$6,$7,NOW(),$8,$9,$10,NOW(),NOW()) RETURNING *`,
    [
      id,
      randomUUID(),
      getConfiguredBayId(),
      `${id}.example`,
      overrides.funding_mode ?? "account-prepaid",
      overrides.state ?? "stopped",
      overrides.desired_state ?? "stopped",
      overrides.billing_state ?? "closed",
      overrides.billing_updated_at ?? new Date(),
      {
        billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
      },
    ],
  );
  await insertComputeInstance(rows[0]);
  return rows[0];
}

async function grant(vm: ComputeVmRow) {
  const project_id = randomUUID();
  await grantComputeVmProjectAccess({
    owner_account_id: vm.owner_account_id,
    vm_id: vm.id,
    project_id,
    ssh_public_key: "ssh-ed25519 AAAAPROJECT project",
    created_by_account_id: vm.owner_account_id,
  });
  return project_id;
}

const work = async (
  vm: ComputeVmRow,
  action: "stop" | "delete" | "reconcile",
) => {
  // (written before a delete is queued)
  if (action === "delete")
    await updateComputeVm(vm.id, { desired_state: "deleted" });
  await handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action,
    idempotency_key: randomUUID(),
  } as any);
};

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30_000);
afterAll(after);
beforeEach(async () => {
  asked.length = 0;
  askProject = async () => {};
  providerStopped = undefined;
  for (const table of [
    "compute_vm_project_access",
    "compute_vm_instances",
    "compute_site_funded_usage",
    "compute_vms",
  ]) {
    await getPool().query(`DELETE FROM ${table}`);
  }
});

describe("the SSH config entries of a deleted VM", () => {
  const due = async () =>
    (await listDeletedVmsWithProjectSshConfig()).map(({ id }) => id);

  it("are removed also from a project that failed before its state was recorded, once its backoff is over", async () => {
    const vm = await insertVm();
    const project_id = await grant(vm);
    // as an earlier version left it: it counted the failure, no more
    await getPool().query(
      `UPDATE compute_vm_project_access SET state='degraded', updated_at=NOW(),
         metadata='{"sync_failures":1}'::jsonb`,
    );
    await work(vm, "delete");
    expect((await getComputeVmById(vm.id))?.state).toBe("deleted");
    // it waits out its backoff
    expect(asked).toEqual([]);
    expect(await due()).toEqual([]);
    await getPool().query(
      "UPDATE compute_vm_project_access SET updated_at=NOW() - INTERVAL '61 seconds'",
    );
    expect(await due()).toEqual([vm.id]);
    await removeSshConfigOfDeletedVms();
    expect(asked).toEqual([{ project_id, enabled: false }]);
    const [{ metadata }] = await listComputeVmProjectAccess({ vm_id: vm.id });
    expect(metadata).toEqual({ ssh_config: "none" });
    // done: never again
    await getPool().query(
      "UPDATE compute_vm_project_access SET updated_at=NOW() - INTERVAL '1 day'",
    );
    expect(await due()).toEqual([]);
    await removeSshConfigOfDeletedVms();
    expect(asked).toHaveLength(1);
  });

  it("are asked about again only where that is not confirmed yet", async () => {
    const vm = await insertVm();
    const confirmed = await grant(vm);
    const silent = await grant(vm);
    askProject = async (project_id) => {
      if (project_id === silent) throw Error("timeout");
    };
    await work(vm, "delete");
    expect(asked.map((x) => x.project_id).sort()).toEqual(
      [confirmed, silent].sort(),
    );
    // from now on, the confirmed one wouldn't answer either
    askProject = async () => {
      throw Error("timeout");
    };
    for (let pass = 1; pass <= 2; pass++) {
      asked.length = 0;
      await getPool().query(
        "UPDATE compute_vm_project_access SET updated_at=NOW() - INTERVAL '1 hour'",
      );
      expect(await due()).toEqual([vm.id]);
      await removeSshConfigOfDeletedVms();
      expect(asked).toEqual([{ project_id: silent, enabled: false }]);
    }
    const said = Object.fromEntries(
      (await listComputeVmProjectAccess({ vm_id: vm.id })).map((access) => [
        access.project_id,
        access.metadata,
      ]),
    );
    expect(said).toEqual({
      [confirmed]: { ssh_config: "none" },
      [silent]: { ssh_config: "unknown", sync_failures: 3 },
    });
  });

  it("are removed at the delete, which ends it", async () => {
    const vm = await insertVm();
    const project_id = await grant(vm);
    await work(vm, "delete");
    expect(asked).toEqual([{ project_id, enabled: false }]);
    expect(await due()).toEqual([]);
  });
});

it("a site-funded run is recorded until its provider stopped, whatever the funding pass does while the projects are told", async () => {
  const vm = await insertVm({
    funding_mode: "site-funded",
    state: "ready",
    desired_state: "running",
    billing_state: "site-funded-running",
    billing_updated_at: new Date(Date.now() - 10 * MINUTE),
  });
  await grant(vm);
  const usage = async () =>
    (
      await getPool().query(
        "SELECT usage_kind, ended_at FROM compute_site_funded_usage WHERE resource_id=$1 ORDER BY ended_at",
        [vm.id],
      )
    ).rows;
  // (control) a running VM's usage is advanced
  await enforceComputeVmFunding();
  expect(await usage()).toHaveLength(1);
  await getPool().query(
    "UPDATE compute_vms SET desired_state='stopped', billing_updated_at=$2 WHERE id=$1",
    [vm.id, new Date(Date.now() - 6 * MINUTE)],
  );
  askProject = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await enforceComputeVmFunding();
  };
  await work(vm, "stop");
  expect(asked).toHaveLength(1);
  const stopped = (await getComputeVmById(vm.id))!;
  expect(stopped).toMatchObject({
    state: "stopped",
    billing_state: "site-funded-stopped",
  });
  expect(stopped.stopped_at!.valueOf() - providerStopped!).toBeLessThan(40);
  expect(stopped.billing_updated_at).toEqual(stopped.stopped_at);
  expect((await usage()).at(-1)).toEqual({
    usage_kind: "running",
    ended_at: stopped.stopped_at,
  });
});

it("a run whose stop was interrupted is recorded until it was seen stopped, however long the projects take", async () => {
  const vm = await insertVm({
    funding_mode: "site-funded",
    state: "stopping",
    desired_state: "stopped",
    billing_state: "site-funded-running",
    billing_updated_at: new Date(Date.now() - 10 * MINUTE),
  });
  await grant(vm);
  askProject = async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  };
  await work(vm, "reconcile");
  expect(asked).toHaveLength(1);
  const stopped = (await getComputeVmById(vm.id))!;
  expect(stopped).toMatchObject({
    state: "stopped",
    billing_state: "site-funded-stopped",
  });
  expect(stopped.stopped_at!.valueOf() - providerStopped!).toBeLessThan(100);
  expect(stopped.billing_updated_at).toEqual(stopped.stopped_at);
});
