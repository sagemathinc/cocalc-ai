/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM's conflicting instances (late create answers that are not the VM's)
// are quarantined: the provider inventory never stops or deletes them, as
// any instance with a VM's name. An admin is reminded daily while one still
// exists, and the record is dropped once the provider, asked strictly where
// the instance was made, no longer has it (a check that fails keeps it).
// A conflicting instance that becomes the VM's own, by the provider's create
// adopting it by name or by a lookup by name, leaves the record in the same
// write. Real work handler, inventory pass and database; only the provider
// is faked.

process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "conflicting-instances-test";

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "./db";
import { managedComputeVmProviderName } from "./resource-names";
import { ensureComputeWorkQueueSchema } from "./schema";
import type { ComputeVmRow, ComputeWorkRow } from "./types";

type FakeInstance = { id: string; zone?: string | null };
// the instances the provider has (all with the VM's name)
let instances: FakeInstance[] = [];
let existsFails: Error | undefined;
let duringLookup: ((vm: ComputeVmRow) => Promise<void>) | undefined;
let duringCheck: ((c: any) => Promise<void>) | undefined;
const orphanStops: string[] = [];
const orphanDeletes: string[] = [];
const alerts: any[] = [];
let vmName = "";
// the provider the fake inventory lists instances under
let listedProvider = "nebius";

jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getComputeVmConfig: jest.fn(async () => ({ environment: "development" })),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async (alert: any) => {
    alerts.push(alert);
  }),
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  listManagedVmDnsRecords: jest.fn(async () => []),
  deleteHostDns: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => {
    throw new Error("SSH readiness timed out");
  },
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  listProviderComputeInventory: jest.fn(async () => ({
    instances: instances.map(({ id, zone }) => ({
      provider: listedProvider,
      instance_id: id,
      name: vmName,
      status: "RUNNING",
      zone: zone ?? undefined,
    })),
    disks: [],
    addresses: [],
    disks_observed: false,
    addresses_observed: false,
  })),
  stopOrphanProviderComputeInstance: jest.fn(async (r: any) => {
    orphanStops.push(r.resource_id);
  }),
  deleteOrphanProviderComputeInstance: jest.fn(async (r: any) => {
    orphanDeletes.push(r.resource_id);
  }),
  providerComputeInstanceExists: jest.fn(async (_vm: any, c: any) => {
    await duringCheck?.(c);
    if (existsFails) throw existsFails;
    return instances.some(
      (i) => i.id === c.instance_id && (i.zone ?? null) === (c.zone ?? null),
    );
  }),
  findProviderComputeInstanceIdByName: jest.fn(
    async (vm: ComputeVmRow, _scope: any, exclude: string[] = []) => {
      await duringLookup?.(vm);
      return instances.find((i) => !exclude.includes(i.id))?.id;
    },
  ),
  inspectProviderComputeVm: jest.fn(async (vm: ComputeVmRow) =>
    instances.some((i) => i.id === vm.provider_instance_id)
      ? {
          status: "running",
          instance: {
            instance_id: vm.provider_instance_id,
            public_ip: "192.0.2.9",
          },
        }
      : { status: "missing", instance: undefined },
  ),
  // As Nebius's own create: an instance with the VM's name is adopted (its
  // own lookup, with no exclusions), and no create request is sent.
  createProviderComputeVm: jest.fn(async () => {
    const existing = instances[0];
    if (!existing) throw new Error("no instance to adopt in this test");
    return {
      instance_id: existing.id,
      public_ip: "192.0.2.9",
      scope_account: "project-1",
    };
  }),
  stopProviderComputeVm: jest.fn(async () => {}),
  detachNebiusComputeVmForIntentionalStop: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
}));

import {
  CONFLICTING_INSTANCE_REMINDER_MS,
  deliverQueuedComputeAlerts,
  handleComputeWork,
  reconcileComputeProviderInventory,
} from "./worker";

const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };
const HOUR = 3_600_000;

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  instances = [];
  listedProvider = "nebius";
  existsFails = undefined;
  duringLookup = undefined;
  duringCheck = undefined;
  orphanStops.length = 0;
  orphanDeletes.length = 0;
  alerts.length = 0;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vm_orphans");
  await getPool().query("DELETE FROM compute_vms");
});

const conflict = (instance_id: string, extra: any = {}) => ({
  instance_id,
  generation: 2,
  requested_at: new Date(Date.now() - 2 * HOUR).toISOString(),
  region: "eu-north1",
  zone: null,
  account: "project-1",
  recorded_at: new Date(Date.now() - 2 * HOUR).toISOString(),
  ...extra,
});

// A Nebius VM (or GCP), ready before, being brought up again (generation 2).
async function vm(opts: {
  provider?: "nebius" | "gcp";
  zone?: string | null;
  instanceId: string;
  metadata?: Record<string, any>;
}): Promise<ComputeVmRow> {
  const id = randomUUID();
  vmName = managedComputeVmProviderName(id, "development");
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,ready_at,metadata)
     VALUES ($1::uuid,$2,$3,'conflicts',$1::uuid::text || '.example',2,'account-prepaid',$4,'eu-north1',$5,'cpu-d3',$6,'on_demand','on_demand',2,'starting','running',NOW() - INTERVAL '1 day',$7) RETURNING *`,
    [
      id,
      randomUUID(),
      getConfiguredBayId(),
      opts.provider ?? "nebius",
      opts.zone ?? null,
      opts.instanceId,
      {
        provider_instance_name: vmName,
        provider_generation_provisioning: true,
        machine: { cpu: 2, ram_gb: 8 },
        billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
        ...(opts.metadata ?? {}),
      },
    ],
  );
  return rows[0];
}

// An inventory pass, then the maintenance pass that delivers what it queued.
async function inventoryAndDelivery() {
  await reconcileComputeProviderInventory();
  await deliverQueuedComputeAlerts();
}

// Inventory passes, with the orphan grace (24 h) taken as over in between.
async function inventoryAcrossTheGrace(passes = 3) {
  for (let i = 0; i < passes; i += 1) {
    await reconcileComputeProviderInventory();
    await getPool().query(
      "UPDATE compute_vm_orphans SET eligible_delete_at=NOW() - INTERVAL '1 hour', stopped_at=COALESCE(stopped_at, NOW() - INTERVAL '25 hours')",
    );
  }
}

const reconcile = (row: ComputeVmRow) =>
  handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: row.id,
    action: "reconcile",
    idempotency_key: `reconcile-${randomUUID()}`,
  } as ComputeWorkRow);

const pendingCreate = (requestedAgoMs: number) => ({
  generation: 2,
  provider: "nebius",
  name: vmName,
  state: "pending",
  requested_at: new Date(Date.now() - requestedAgoMs).toISOString(),
  region: "eu-north1",
  zone: null,
  account: "project-1",
  prior_instance_id: "id-prior",
});

it("a conflicting instance is never stopped or deleted by the inventory, across the grace", async () => {
  const row = await vm({
    instanceId: "id-B",
    metadata: { conflicting_instances: [conflict("id-A")] },
  });
  instances = [{ id: "id-A" }, { id: "id-B" }];
  await inventoryAcrossTheGrace();
  expect(orphanStops).toEqual([]);
  expect(orphanDeletes).toEqual([]);
  const { rows } = await getPool().query("SELECT * FROM compute_vm_orphans");
  expect(rows).toEqual([]);
  // still recorded (it still exists)
  expect(
    (await getComputeVmById(row.id))!.metadata.conflicting_instances,
  ).toEqual([expect.objectContaining({ instance_id: "id-A" })]);
});

it("GCP: two instances with the same name in two zones are neither stopped nor deleted, and both stay recorded", async () => {
  const name = "same-name";
  const row = await vm({
    provider: "gcp",
    zone: "us-west1-c",
    instanceId: name,
    metadata: {
      conflicting_instances: [
        conflict(name, { zone: "us-west1-a" }),
        conflict(name, { zone: "us-west1-b" }),
      ],
    },
  });
  instances = [
    { id: name, zone: "us-west1-a" },
    { id: name, zone: "us-west1-b" },
    { id: name, zone: "us-west1-c" },
  ];
  listedProvider = "gcp";
  await inventoryAcrossTheGrace();
  expect(orphanStops).toEqual([]);
  expect(orphanDeletes).toEqual([]);
  expect(
    (await getComputeVmById(row.id))!.metadata.conflicting_instances.map(
      (c: any) => c.zone,
    ),
  ).toEqual(["us-west1-a", "us-west1-b"]);
});

it("a conflicting instance the provider's create adopts by name becomes the VM's, leaves the record, and keeps running", async () => {
  // B's create made nothing and is taken as absent (sent 11 minutes ago);
  // the retry's create adopts A, recorded as conflicting, by its name
  const row = await vm({
    instanceId: "id-prior",
    metadata: {
      provider_create: pendingCreate(11 * 60_000),
      conflicting_instances: [conflict("id-A")],
    },
  });
  instances = [{ id: "id-A" }];
  await expect(reconcile(row)).rejects.toThrow("SSH readiness timed out");
  const after = (await getComputeVmById(row.id))!;
  expect(after.provider_instance_id).toBe("id-A");
  expect(after.metadata.conflicting_instances).toEqual([]);
  expect(after.metadata.provider_create).toMatchObject({
    state: "confirmed",
    instance_id: "id-A",
  });
  await inventoryAcrossTheGrace();
  expect(orphanStops).toEqual([]);
  expect(orphanDeletes).toEqual([]);
  expect(instances).toEqual([{ id: "id-A" }]);
});

it("a lookup by name that returns an instance recorded as conflicting meanwhile makes it the VM's, and leaves the record", async () => {
  const row = await vm({
    instanceId: "id-prior",
    metadata: { provider_create: pendingCreate(60_000) },
  });
  instances = [{ id: "id-A" }];
  // A's late answer is recorded as conflicting while the lookup runs
  duringLookup = async (current) => {
    duringLookup = undefined;
    await getPool().query(
      `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{conflicting_instances}',$2::jsonb) WHERE id=$1`,
      [current.id, JSON.stringify([conflict("id-A")])],
    );
  };
  await expect(reconcile(row)).rejects.toThrow("SSH readiness timed out");
  const after = (await getComputeVmById(row.id))!;
  expect(after.provider_instance_id).toBe("id-A");
  expect(after.metadata.conflicting_instances).toEqual([]);
  await inventoryAcrossTheGrace();
  expect(orphanStops).toEqual([]);
});

it("reminds daily while the instance exists, keeps the record when the check fails, and drops it once the instance is gone", async () => {
  const row = await vm({
    instanceId: "id-B",
    metadata: {
      conflicting_instances: [
        conflict("id-A", {
          recorded_at: new Date(Date.now() - 25 * HOUR).toISOString(),
        }),
      ],
    },
  });
  instances = [{ id: "id-A" }, { id: "id-B" }];
  const reminders = () =>
    alerts.filter((a) => a.subject.includes("still has a second"));
  await inventoryAndDelivery();
  expect(reminders()).toHaveLength(1);
  expect(reminders()[0].body).toContain("NOT stopped or deleted");
  expect(reminders()[0].body).toContain("'id-B'");
  // not again the same day
  await inventoryAndDelivery();
  expect(reminders()).toHaveLength(1);
  // a day later, again
  await getPool().query(
    `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{conflicting_instances,0,reminded_at}',to_jsonb($2::text)) WHERE id=$1`,
    [
      row.id,
      new Date(
        Date.now() - CONFLICTING_INSTANCE_REMINDER_MS - 60_000,
      ).toISOString(),
    ],
  );
  await inventoryAndDelivery();
  expect(reminders()).toHaveLength(2);
  // the check fails (the provider cannot be asked): kept
  instances = [{ id: "id-B" }];
  existsFails = new Error("provider API unavailable");
  await inventoryAndDelivery();
  expect(
    (await getComputeVmById(row.id))!.metadata.conflicting_instances,
  ).toHaveLength(1);
  // the provider no longer has it: dropped
  existsFails = undefined;
  await inventoryAndDelivery();
  expect(
    (await getComputeVmById(row.id))!.metadata.conflicting_instances,
  ).toEqual([]);
});

it("after an awaited check, only that recorded occurrence changes: one recorded again meanwhile stays", async () => {
  const row = await vm({
    instanceId: "id-B",
    metadata: { conflicting_instances: [conflict("id-A")] },
  });
  // the check finds A gone; meanwhile A (the same instance) was recorded
  // again by a newer late answer
  const again = conflict("id-A", { recorded_at: new Date().toISOString() });
  duringCheck = async () => {
    duringCheck = undefined;
    await getPool().query(
      `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{conflicting_instances}',$2::jsonb) WHERE id=$1`,
      [row.id, JSON.stringify([again])],
    );
  };
  instances = [];
  await reconcileComputeProviderInventory();
  expect(
    (await getComputeVmById(row.id))!.metadata.conflicting_instances,
  ).toEqual([again]);
});
