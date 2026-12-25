/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM with a cloud drive for /home, as its owner asks for it: what is offered, what is
// created and refused, and what is deleted. The API and the database are real; the
// provider, its prices, sign-in and the site's settings are not.

import { randomUUID } from "node:crypto";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { cloudHomeOffer } from "@cocalc/server/compute/cloud-home/offer";
import { getComputeVmById } from "@cocalc/server/compute/db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "@cocalc/server/compute/schema";
import { handleComputeWork } from "@cocalc/server/compute/worker";
import { after, before, getPool } from "@cocalc/server/test";
import {
  createVm,
  deleteVm,
  setVmFundingMode,
  setVmMachineType,
  setVmTtl,
} from "./compute";

let mockSettings: Record<string, unknown>;
let mockBinary: string | undefined;
let mockStorage: boolean;
let mockLimits: { max_volumes: number; max_bytes: number };
const mockAdmins = new Set<string>();

jest.mock("@cocalc/database/settings/server-settings", () => ({
  ...jest.requireActual("@cocalc/database/settings/server-settings"),
  getServerSettings: async () => mockSettings,
}));
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async (account_id: string) => mockAdmins.has(account_id),
}));
jest.mock("@cocalc/server/compute/cloud-home/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/cloud-home/config"),
  getCloudHomeConfig: async () => (mockStorage ? {} : undefined),
}));
jest.mock("@cocalc/server/compute/cloud-home/sb-cloud-binary", () => ({
  ...jest.requireActual("@cocalc/server/compute/cloud-home/sb-cloud-binary"),
  pinnedSbCloudBinary: async () => {
    if (!mockBinary) throw new Error("no build is pinned");
    return { sha256: mockBinary };
  },
}));
jest.mock("@cocalc/server/compute/cloud-home/limits", () => ({
  ...jest.requireActual("@cocalc/server/compute/cloud-home/limits"),
  cloudHomeLimits: async () => mockLimits,
}));
jest.mock("@cocalc/server/compute/cloud-home/buckets", () => {
  const actual = jest.requireActual(
    "@cocalc/server/compute/cloud-home/buckets",
  );
  return {
    ...actual,
    placeCloudVolume: async (region: string) => {
      if (region === "far-away1")
        throw new actual.CloudVolumePlacementError("no bucket can take it");
      return { bucket: "b", region: "weur" };
    },
  };
});
jest.mock("@cocalc/server/compute/placement", () => ({
  ...jest.requireActual("@cocalc/server/compute/placement"),
  selectNebiusComputeMachine: () => ({
    name: "4vcpu-16gb",
    platform: "cpu-d3",
    platform_label: "AMD",
    vcpus: 4,
    memory_gib: 16,
    gpus: 0,
    allowed_for_preemptibles: true,
  }),
}));
jest.mock("@cocalc/server/cloud/providers", () => ({
  ...jest.requireActual("@cocalc/server/cloud/providers"),
  loadNebiusInstanceTypes: async () => [],
}));
jest.mock("@cocalc/server/cloud/host-util", () => ({
  ...jest.requireActual("@cocalc/server/cloud/host-util"),
  getNebiusMinimumBootDiskGb: async () => 20,
}));
jest.mock("@cocalc/server/compute/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/config"),
  getComputeVmConfig: async () => ({
    max_ttl_minutes: 1440,
    max_boot_disk_gb: 1000,
    max_active_per_account: 100,
    max_active_total: 100,
    environment: "test",
    staging_legacy_provider: false,
  }),
  requireComputeVmCreateAllowed: () => undefined,
  requireComputeVmStartAllowed: () => undefined,
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  assertDedicatedHostAdmissionForAccount: async () => undefined,
}));
jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: async () => undefined,
  requireComputeOwnerFreshAuth: async () => undefined,
}));
jest.mock("@cocalc/server/conat/project-remote-access", () => ({
  ...jest.requireActual("@cocalc/server/conat/project-remote-access"),
  resolveProjectReferenceAllowRemote: async (project: object) => project,
}));
jest.mock("@cocalc/server/compute/provider", () => ({
  ...jest.requireActual("@cocalc/server/compute/provider"),
  getProviderComputeRegions: async () => new Set(["us-west1"]),
  requireProviderComputeSubnetwork: async () => undefined,
}));
const mockRate = (usd: string, billing_state: string) => ({
  hourly_cost_usd: usd,
  pricing_snapshot: {
    version: 1,
    billing_state,
    hourly_cost_usd: usd,
    components: [
      {
        key: "disk",
        label: "x",
        hourly_cost_usd: usd,
        billing_states: ["running", "stopped"],
      },
    ],
    configuration: {},
  },
});
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  estimateDedicatedHostRate: async ({ billing_state }) =>
    mockRate(billing_state === "stopped" ? "0.02" : "0.2", billing_state),
}));

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 60_000);
afterAll(after);
let owner: string;
beforeEach(async () => {
  for (const table of [
    "compute_resource_work",
    "compute_resource_events",
    "compute_cloud_volumes",
    "compute_vms",
  ])
    await getPool().query(`DELETE FROM ${table}`);
  owner = await makeAccount();
  mockAdmins.clear();
  mockBinary = "ab".repeat(32);
  mockStorage = true;
  mockLimits = { max_volumes: 2, max_bytes: 200e9 };
  mockSettings = {
    dns: "example.com",
    managed_vm_home_offered: "yes",
    managed_vm_home_usd_per_gb_month: "0.05",
    managed_vm_home_buckets: "weur=b",
  };
});

async function makeAccount() {
  const id = randomUUID();
  await getPool().query(
    "INSERT INTO accounts (account_id, home_bay_id, created) VALUES ($1,$2,NOW())",
    [id, getConfiguredBayId()],
  );
  return id;
}

let made = 0;
const create = async (overrides: object = {}) =>
  await createVm({
    account_id: owner,
    name: `box-${++made}`,
    provider: "nebius",
    region: "eu-north1",
    machine_type: "4vcpu-16gb",
    provider_spec: { platform: "cpu-d3" },
    pricing_model: "on_demand",
    funding_mode: "account-prepaid",
    boot_disk_gb: 60,
    cloud_home: true,
    ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx test",
    idempotency_key: randomUUID(),
    ...overrides,
  } as any);
const count = async (sql: string) =>
  (await getPool().query(`SELECT COUNT(*)::int AS n FROM ${sql}`)).rows[0].n;
/** as its first start does it */
async function makeDrive(vm: { id: string }) {
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_cloud_volumes
       (id, vm_id, owner_account_id, owning_bay_id, role, bucket, state,
        password_encrypted, charge_from, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'home', 'b', 'ready', 'secret', NOW(), NOW(), NOW())`,
    [id, vm.id, owner, getConfiguredBayId()],
  );
  return id;
}
const drive = async (id: string) =>
  (
    await getPool().query("SELECT * FROM compute_cloud_volumes WHERE id=$1", [
      id,
    ])
  ).rows[0];
const sameKey = () => ({ idempotency_key: randomUUID() });

test("what is offered, and to whom: nothing unless all of it is set up", async () => {
  expect(await cloudHomeOffer(owner)).toEqual({
    providers: ["nebius"],
    usd_per_gb_month: "0.05",
    max_gb: 200,
    max_volumes: 2,
  });
  for (const offered of ["no", "", undefined, "true", "everyone"]) {
    mockSettings.managed_vm_home_offered = offered;
    expect(await cloudHomeOffer(owner)).toBeUndefined();
  }
  mockSettings.managed_vm_home_offered = "admins";
  expect(await cloudHomeOffer(owner)).toBeUndefined();
  await expect(create()).rejects.toThrow("isn't available on this site");
  mockAdmins.add(owner);
  expect(await cloudHomeOffer(owner)).toBeDefined();
  for (const setting of [
    "managed_vm_home_usd_per_gb_month",
    "managed_vm_home_buckets",
  ]) {
    const value = mockSettings[setting];
    mockSettings[setting] = "";
    expect(await cloudHomeOffer(owner)).toBeUndefined();
    mockSettings[setting] = value;
  }
  mockBinary = undefined;
  expect(await cloudHomeOffer(owner)).toBeUndefined();
  mockBinary = "ab".repeat(32);
  mockStorage = false;
  expect(await cloudHomeOffer(owner)).toBeUndefined();
  mockStorage = true;
  mockLimits.max_volumes = 0;
  expect(await cloudHomeOffer(owner)).toBeUndefined();
  expect(await count("compute_vms")).toBe(0);
});

test("a stopped VM with one costs nothing itself; one that didn't ask for it has none", async () => {
  const vm = await getComputeVmById((await create()).id);
  expect(vm!.metadata).toMatchObject({
    cloud_home: true,
    billing: { stopped_rate: { hourly_cost_usd: expect.stringMatching(/^0/) } },
  });
  expect(Number(vm!.metadata.billing.stopped_rate.hourly_cost_usd)).toBe(0);
  expect(
    Number(vm!.metadata.billing.running_rates.on_demand.hourly_cost_usd),
  ).toBe(0.2);
  const other = await getComputeVmById(
    (await create({ cloud_home: undefined })).id,
  );
  expect(other!.metadata.cloud_home).toBeUndefined();
  expect(Number(other!.metadata.billing.stopped_rate.hourly_cost_usd)).toBe(
    0.02,
  );
});

test("what can't have one is refused, and nothing is made", async () => {
  for (const [overrides, why] of [
    [{ pricing_model: "spot" }, "Spot"],
    [{ allow_on_demand_fallback: true }, "Spot"],
    [{ ttl_minutes: 60 }, "time at which it is deleted"],
    [{ region: "far-away1" }, "isn't available in far-away1"],
    [
      {
        provider: "gcp",
        region: "us-west1",
        zone: "us-west1-a",
        machine_type: "e2-standard-2",
        provider_spec: undefined,
      },
      "can't have a cloud drive",
    ],
  ] as [object, string][]) {
    await expect(create(overrides)).rejects.toThrow(why);
  }
  expect(await count("compute_vms")).toBe(0);
});

test("an agent can't create one, with or without a time at which it is deleted", async () => {
  const project_id = randomUUID();
  const agent = {
    account_id: undefined,
    project_id,
    agent_auth: { project_id, account_id: owner, token_fingerprint: "f" },
  };
  for (const ttl_minutes of [undefined, 60]) {
    await expect(create({ ...agent, ttl_minutes })).rejects.toThrow(
      "its owner has to do that",
    );
  }
  expect(await count("compute_vms")).toBe(0);
});

test("an account has only so many, with those that aren't made yet", async () => {
  const [first, second] = [await create(), await create()];
  await expect(create()).rejects.toThrow(
    "allows 2 cloud drives, and you have 2",
  );
  await makeDrive(first);
  await expect(create()).rejects.toThrow("you have 2");
  await create({ cloud_home: undefined });
  // another account has its own
  const before = owner;
  owner = await makeAccount();
  await create();
  owner = before;
  // one that is being deleted counts no more
  await deleteVm({
    account_id: owner,
    id_or_name: second.id,
    delete_home: true,
    ...sameKey(),
  });
  await create();
  // one that stayed without its VM does
  await getPool().query(
    "UPDATE compute_vms SET deleted_at=NOW(), desired_state='deleted' WHERE id=$1",
    [first.id],
  );
  await expect(create()).rejects.toThrow("you have 2");
});

test("and so many new ones a day, also if it deletes them at once", async () => {
  for (let i = 0; i < 4; i++) {
    const { id } = await create();
    await getPool().query(
      "UPDATE compute_vms SET deleted_at=NOW(), desired_state='deleted' WHERE id=$1",
      [id],
    );
  }
  await expect(create()).rejects.toThrow(
    "made 4 VMs with a cloud drive in the last 24 hours, and your membership allows 4",
  );
  await create({ cloud_home: undefined });
  await getPool().query(
    "UPDATE compute_vms SET created_at=NOW() - INTERVAL '25 hours' WHERE owner_account_id=$1",
    [owner],
  );
  await create();
});

test("also if the drives themselves were removed, and if two are made at once", async () => {
  for (let i = 0; i < 3; i++) {
    const vm = await create();
    const id = await makeDrive(vm);
    await deleteVm({
      account_id: owner,
      id_or_name: vm.id,
      delete_home: true,
      ...sameKey(),
    });
    await getPool().query("DELETE FROM compute_cloud_volumes WHERE id=$1", [
      id,
    ]);
    await getPool().query(
      "UPDATE compute_vms SET deleted_at=NOW(), state='deleted' WHERE id=$1",
      [vm.id],
    );
  }
  // (one is left)
  const made = await Promise.allSettled([create(), create()]);
  expect(made.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  await expect(create()).rejects.toThrow("made 4 VMs with a cloud drive");
});

test("it is deleted only together with its drive, and only if its owner says so", async () => {
  const vm = await create();
  const id = await makeDrive(vm);
  const del = (delete_home?: any) =>
    deleteVm({
      account_id: owner,
      id_or_name: vm.id,
      delete_home,
      ...sameKey(),
    });
  for (const answer of [undefined, false, "yes"]) {
    await expect(del(answer)).rejects.toThrow("stop the VM instead");
  }
  expect((await getComputeVmById(vm.id))!.desired_state).toBe("running");
  expect(await drive(id)).toMatchObject({
    state: "ready",
    password_encrypted: "secret",
  });
  // (all or nothing: a VM whose drive can't be deleted isn't either)
  await getPool().query(
    "ALTER TABLE compute_cloud_volumes ADD CONSTRAINT broken CHECK (state <> 'deleting')",
  );
  try {
    await expect(del(true)).rejects.toThrow("broken");
  } finally {
    await getPool().query(
      "ALTER TABLE compute_cloud_volumes DROP CONSTRAINT broken",
    );
  }
  expect((await getComputeVmById(vm.id))!.desired_state).toBe("running");
  await del(true);
  const { desired_state, metadata } = (await getComputeVmById(vm.id))!;
  expect(desired_state).toBe("deleted");
  // (so no start by its owner can take the VM's delete back: the drive's can't be)
  expect(metadata).not.toHaveProperty("delete_unsent");
  expect(await drive(id)).toMatchObject({
    state: "deleting",
    password_encrypted: null,
    delete_reason: "vm-delete",
    delete_requested_by: owner,
    // (its last hours are still to be charged)
    billing_state: "open",
  });
});

test("a VM without one is deleted as before", async () => {
  const vm = await create({ cloud_home: undefined });
  await deleteVm({ account_id: owner, id_or_name: vm.id, ...sameKey() });
  expect(await getComputeVmById(vm.id)).toMatchObject({
    desired_state: "deleted",
    metadata: { delete_unsent: true },
  });
});

test("it gets no time at which it is deleted later either", async () => {
  const vm = await create();
  const ttl = (ttl_minutes: number | null) =>
    setVmTtl({
      account_id: owner,
      id_or_name: vm.id,
      ttl_minutes,
      ...sameKey(),
    });
  await expect(ttl(60)).rejects.toThrow("time at which it is deleted");
  await ttl(null);
  expect((await getComputeVmById(vm.id))!.expires_at).toBeNull();
});

test("another machine doesn't bring back the price of a stopped disk", async () => {
  const vm = await create();
  await getPool().query(
    `UPDATE compute_vms SET state='stopped', desired_state='stopped',
            machine_type='2vcpu-8gb' WHERE id=$1`,
    [vm.id],
  );
  await setVmMachineType({
    account_id: owner,
    id_or_name: vm.id,
    machine_type: "4vcpu-16gb",
    ...sameKey(),
  });
  const { machine_type, metadata } = (await getComputeVmById(vm.id))!;
  expect(machine_type).toBe("4vcpu-16gb");
  expect(Number(metadata.billing.stopped_rate.hourly_cost_usd)).toBe(0);
});

test("who paid before is stored when that changes, for the charge of the drive", async () => {
  const vm = await create();
  await getPool().query(
    "UPDATE compute_vms SET state='stopped', desired_state='stopped', stopped_at=NOW() WHERE id=$1",
    [vm.id],
  );
  const from = Date.now();
  for (const funding_mode of ["account-postpaid", "account-prepaid"] as const) {
    await getPool().query("DELETE FROM compute_resource_work");
    await setVmFundingMode({
      account_id: owner,
      id_or_name: vm.id,
      funding_mode,
      ...sameKey(),
    });
    const { rows } = await getPool().query(
      "SELECT * FROM compute_resource_work WHERE resource_id=$1",
      [vm.id],
    );
    for (const row of rows) await handleComputeWork(row);
    expect((await getComputeVmById(vm.id))!.funding_mode).toBe(funding_mode);
  }
  const { payer_changes } = (await getComputeVmById(vm.id))!.metadata.billing;
  expect(payer_changes.map(({ funding_mode }) => funding_mode)).toEqual([
    "account-prepaid",
    "account-postpaid",
  ]);
  const times = payer_changes.map(({ until }) => Date.parse(until));
  expect(times[0]).toBeGreaterThanOrEqual(from);
  expect(times[1]).toBeGreaterThanOrEqual(times[0]);
  expect(times[1]).toBeLessThanOrEqual(Date.now());
});
