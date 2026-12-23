/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A lost work lease is never handled like another error on a path that holds
// the lease: the catches that log a failure and carry on (DNS publication,
// project-access sync, the SSH wait while marking a VM ready, SSH identity
// cleanup during removal, the Nebius price-cap check) rethrow it first. The
// work is rejected, and nothing further is written. Runs the real work
// handler; the lease loss surfaces from the call each catch guards.

import type { ComputeVmRow } from "./types";

let vmRow: any;
let observed: { status: string; instance?: any };
let grants: any[] = [];
const log: string[] = [];
// which guarded call reports the lost lease
let leaseLostAt:
  | "dns"
  | "project-config"
  | "ssh-wait"
  | "ssh-identity-delete"
  | "price-cap"
  | undefined;

const leaseLost = (at: typeof leaseLostAt) => {
  if (leaseLostAt !== at) return;
  const { ComputeWorkLeaseLostError } = jest.requireActual("./work-lease");
  log.push(`lease-lost:${at}`);
  throw new ComputeWorkLeaseLostError();
};

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => {
    log.push("db:read");
    return vmRow;
  },
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    log.push(`vm:${Object.keys(patch).sort().join(",")}`);
    return vmRow;
  },
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    const patch = updates(vmRow);
    vmRow = { ...vmRow, ...patch };
    log.push(`vm:${Object.keys(patch).sort().join(",")}`);
    return { vm: vmRow, applied: true };
  },
  updateComputeVmProviderObservation: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async (work: any) => {
    log.push(`enqueue:${work.action}`);
  },
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  detachComputeVolumeFromVm: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => grants,
  updateComputeVmProjectAccessState: async (opts: any) => {
    log.push(`grant:${opts.state}`);
  },
}));
jest.mock("@cocalc/server/projects/managed-vm-ssh-config", () => ({
  syncManagedVmProjectSshConfig: async () => {
    leaseLost("project-config");
  },
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => {
    leaseLost("ssh-wait");
    throw new Error("SSH readiness timed out");
  },
  deleteComputeVmSshIdentity: async () => {
    leaseLost("ssh-identity-delete");
  },
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => {
    leaseLost("dns");
    return { record_id: "dns-1" };
  },
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    log.push(`billing:${opts.billing_state}`);
  },
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    log.push("billing:closed");
  },
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: async () => observed,
  nebiusComputeSpotPriceStopCap: async () => {
    leaseLost("price-cap");
    return undefined;
  },
  ensureProviderComputeSshAccess: async () => undefined,
  replaceProviderComputeInstance: async () => {
    log.push("provider:replace");
  },
  stopProviderComputeVm: async () => {
    log.push("provider:stop");
  },
  deleteProviderComputeVm: async () => {
    log.push("provider:delete");
  },
  detachNebiusComputeVmForIntentionalStop: async () => undefined,
  releaseProviderComputePublicAddress: async () => undefined,
}));

import { handleComputeWork } from "./worker";
import { ComputeWorkLeaseLostError } from "./work-lease";

const rate = {
  hourly_cost_usd: "0.010000",
  pricing_snapshot: { version: 1, components: [] },
};

function vm(overrides: Partial<ComputeVmRow> & Record<string, any> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "gcp",
    region: "us-west1",
    zone: "us-west1-a",
    machine_type: "m",
    provider_instance_id: "box-instance",
    public_hostname: "box.example.com",
    state: "ready",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    bootstrap_revision: 1,
    ssh_user: "user",
    public_ip: "1.2.3.4",
    home_volume_id: null,
    funding_mode: "account-prepaid",
    billing_state: "running",
    ready_at: new Date(Date.now() - 3_600_000),
    updated_at: new Date(),
    ...overrides,
    metadata: {
      provider_generation_provisioning: false,
      billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
      ...(overrides.metadata ?? {}),
    },
  };
}

const running = {
  status: "running",
  instance: { instance_id: "box-instance", public_ip: "1.2.3.4" },
};
const work = (action: string) =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action,
    idempotency_key: `${action}-1`,
  } as any);
// everything after the guarded call reported the lost lease
const afterLeaseLoss = () =>
  log.slice(log.findIndex((e) => e.startsWith("lease-lost:")) + 1);

beforeEach(() => {
  log.length = 0;
  grants = [];
  leaseLostAt = undefined;
  observed = running;
});

it("DNS publication: the lease loss is rethrown, and DNS is not marked degraded", async () => {
  vmRow = vm({ dns_state: "pending" });
  leaseLostAt = "dns";
  await expect(work("reconcile")).rejects.toBeInstanceOf(
    ComputeWorkLeaseLostError,
  );
  expect(log).toContain("lease-lost:dns");
  expect(afterLeaseLoss()).toEqual([]);
  expect(vmRow.dns_state).toBe("pending");
});

it("project-access sync: the lease loss is rethrown, and the grant is not marked degraded", async () => {
  vmRow = vm({
    desired_state: "stopped",
    state: "stopped",
    public_ip: null,
    billing_state: "stopped",
  });
  observed = { status: "stopped", instance: { instance_id: "box-instance" } };
  grants = [
    {
      vm_id: vmRow.id,
      project_id: "33333333-3333-4333-8333-333333333333",
      ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample",
      state: "pending",
      revoked_at: null,
      updated_at: new Date(),
      metadata: {},
    },
  ];
  leaseLostAt = "project-config";
  await expect(work("reconcile")).rejects.toBeInstanceOf(
    ComputeWorkLeaseLostError,
  );
  expect(log).toContain("lease-lost:project-config");
  expect(afterLeaseLoss()).toEqual([]);
});

it("the SSH wait while marking a VM ready: the lease loss is rethrown, with no repair check", async () => {
  // a Nebius VM restarted after it was ready: a failed SSH wait could repair
  // it by replacing its instance
  vmRow = vm({
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    state: "starting",
  });
  leaseLostAt = "ssh-wait";
  await expect(work("reconcile")).rejects.toBeInstanceOf(
    ComputeWorkLeaseLostError,
  );
  expect(log).toContain("lease-lost:ssh-wait");
  expect(afterLeaseLoss()).toEqual([]);
  expect(vmRow.metadata.provision_failures).toBeUndefined();
});

it("SSH identity cleanup during removal: the lease loss is rethrown", async () => {
  vmRow = vm({ desired_state: "deleted", state: "deleting" });
  leaseLostAt = "ssh-identity-delete";
  await expect(work("delete")).rejects.toBeInstanceOf(
    ComputeWorkLeaseLostError,
  );
  expect(log).toContain("lease-lost:ssh-identity-delete");
  expect(afterLeaseLoss()).toEqual([]);
});

it("the Nebius price-cap check: the lease loss is rethrown, with no spot recovery", async () => {
  vmRow = vm({
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    desired_pricing_model: "spot",
    effective_pricing_model: "spot",
  });
  observed = { status: "stopped", instance: { instance_id: "box-instance" } };
  leaseLostAt = "price-cap";
  await expect(work("reconcile")).rejects.toBeInstanceOf(
    ComputeWorkLeaseLostError,
  );
  expect(log).toContain("lease-lost:price-cap");
  expect(afterLeaseLoss()).toEqual([]);
  expect(vmRow.state).toBe("ready");
});
