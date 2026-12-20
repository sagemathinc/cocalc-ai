/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A cloud /home VM on Nebius keeps nothing when stopped. A start that is
// given up on (PROVISION_FAILURE_LIMIT failures) may have left the boot disk
// Nebius creates before the instance: it is deleted, like a stop's, before
// the VM is marked stopped, and a failing delete keeps the VM "stopping",
// retried by "stop" work. And a VM that moved away from a Nebius region has
// whatever it left there deleted by durable work.

let vmRow: any;
const calls: string[] = [];
const enqueued: any[] = [];
let bootDiskDeleteError: Error | undefined;
let createError: Error | undefined;
let deletedAt: any[] = [];

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
// the stop's intent check reads the VM as the lock would (here: the mocked db)
jest.mock("./scheduled-stop", () => {
  const actual = jest.requireActual("./scheduled-stop");
  return {
    ...actual,
    lockedStopIntent: async (id: string, expected: any, opts: any) => {
      const row = await require("./db").getComputeVmById(id);
      return actual.stopIntentHolds(row, expected, opts) ? row : undefined;
    },
  };
});
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  // (updateComputeVmIf: the check and the write, against this mock)
  updateComputeVmIf: async (id: string, patch: any, holds: any) => {
    const m = jest.requireMock("./db") as any;
    const current = await m.getComputeVmById(id);
    return current && holds(current)
      ? { vm: await m.updateComputeVm(id, patch) }
      : { vm: current, skipped: true };
  },
  computeInstanceGenerationEnded: async () => false,
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    if (patch.state) calls.push(`state ${patch.state}`);
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  setComputeVmProvisionFailures: async (_id: string, value: any) => {
    const metadata = { ...(vmRow.metadata ?? {}) };
    if (value == null) delete metadata.provision_failures;
    else metadata.provision_failures = value;
    vmRow = { ...vmRow, metadata };
    return vmRow;
  },
  markComputeVmStopCleanupPending: async (_id: string, pending: any) => {
    vmRow = {
      ...vmRow,
      public_ip: null,
      metadata: { ...vmRow.metadata, stop_cleanup_pending: pending },
    };
    return vmRow;
  },
  clearComputeVmBootDiskId: async () => {
    calls.push("boot disk id cleared");
    const { diskIds: _d, ...runtime } = vmRow.metadata.runtime ?? {};
    const { stop_cleanup_pending: _p, ...metadata } = vmRow.metadata;
    vmRow = { ...vmRow, metadata: { ...metadata, runtime } };
    return vmRow;
  },
  clearComputeVmOldLocationCleanup: async (_id: string, cleanup: any) => {
    calls.push("old location cleanup cleared");
    const { old_location_cleanup, ...metadata } = vmRow.metadata ?? {};
    if (JSON.stringify(old_location_cleanup) !== JSON.stringify(cleanup))
      return vmRow;
    vmRow = { ...vmRow, metadata };
    return vmRow;
  },
  updateComputeVmProviderObservation: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async (work: any) => {
    enqueued.push(work);
    return "w2";
  },
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  // (the provider has no server of the VM left: the stop completes)
  providerComputeInstancesLeft: async () => [],
  inspectProviderComputeVm: async () => ({
    status: "missing",
    instance: undefined,
  }),
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    address: "1.2.3.4",
  }),
  createProviderComputeVm: async () => {
    calls.push("create");
    throw createError ?? new Error("RESOURCE_EXHAUSTED: quota");
  },
  stopProviderComputeVm: async () => {
    calls.push("provider stop");
  },
  detachNebiusComputeVmForIntentionalStop: async (vm: any) => {
    calls.push("delete instance");
    deletedAt.push({ what: "instance", region: vm.region, vm });
  },
  deleteProviderComputeBootDisk: async (vm: any) => {
    calls.push("delete boot disk");
    deletedAt.push({ what: "boot disk", region: vm.region, vm });
    if (bootDiskDeleteError) throw bootDiskDeleteError;
  },
  releaseProviderComputePublicAddress: async () => undefined,
}));
jest.mock("./cloud-home/lifecycle", () => ({
  ...jest.requireActual("./cloud-home/lifecycle"),
  // (the real one has nothing to save without an address on a server
  // that never became ready, or once its copy was released)
  saveCloudHomeBeforeStop: async (_vm: any, target: any) => {
    calls.push(target ? "save /home" : "final save check, no address");
    return target
      ? { outcome: "saved", roles: ["home"] }
      : { outcome: "nothing", reason: "released" };
  },
  cloudHomeInstanceGone: async () => {
    calls.push("instance gone");
  },
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async (_vm: any, fn: any) =>
    await fn({ privateKeyPath: "/tmp/key" }),
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
  updateComputeVmProjectAccessState: async () => undefined,
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => undefined,
  closeDedicatedHostPurchaseSessionForAccount: async () => undefined,
}));

import {
  GAVE_UP_START_STOP_PREFIX,
  handleComputeWork,
  oldLocationVm,
  PROVISION_FAILURE_LIMIT,
  PROVISION_FAILURE_SPACING_MS,
  RetryableComputeWorkError,
  stopWorkKeepsError,
} from "./worker";
import { nebiusQuotaError } from "./providers/nebius";

const VM_ID = "11111111-1111-4111-8111-111111111111";

function nebiusVm(overrides: any = {}) {
  return {
    id: VM_ID,
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    machine_type: "8vcpu-32gb",
    provider_instance_id: "cocalc-test-vm-1",
    boot_disk_id: "cocalc-test-vm-1-boot",
    state: "stopped",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 3,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: null,
    funding_mode: "account-prepaid",
    metadata: {
      cloud_home: true,
      temporary_home: true,
      provider_instance_name: "cocalc-test-vm-1",
    },
    ...overrides,
  };
}

const T0 = Date.parse("2026-12-12T00:00:00Z");
const work = (action: string, idempotency_key = `${action}-1`) =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: VM_ID,
    action,
    idempotency_key,
  } as any);

/** Start until the worker gives up (billing is not set up here, so the
 * last start may throw after the VM's row is written). */
async function startUntilGivenUp() {
  for (let i = 0; i < PROVISION_FAILURE_LIMIT; i += 1) {
    jest.setSystemTime(T0 + i * PROVISION_FAILURE_SPACING_MS);
    await work("start", `start-${i}`).catch(() => undefined);
  }
}

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: [
      "nextTick",
      "setImmediate",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "queueMicrotask",
    ],
  });
  calls.length = 0;
  enqueued.length = 0;
  deletedAt = [];
  bootDiskDeleteError = undefined;
  createError = undefined;
});
afterEach(() => jest.useRealTimers());

describe("a Nebius start that fails on a quota of ours", () => {
  it("is stopped at once with the plain-language reason, not tried 3 times", async () => {
    vmRow = nebiusVm();
    createError = nebiusQuotaError(
      new Error(
        "RESOURCE_EXHAUSTED: Quota limit exceeded: quota compute.instance.non-gpu.vcpu in eu-north1: 2 of 0",
      ),
      { region: "eu-north1", machine_type: "8vcpu-32gb" },
    ) as Error;
    jest.setSystemTime(T0);
    await work("start", "start-0").catch(() => undefined);
    expect(calls.filter((c) => c === "create")).toHaveLength(1);
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      error:
        "Nebius has no capacity left for this machine type in eu-north1 for CoCalc right now (quota reached); choose another machine or region.",
    });
    // whatever the start left is deleted, as for any start given up on
    expect(calls.indexOf("state stopped")).toBeGreaterThan(
      calls.indexOf("delete boot disk"),
    );
  });

  it("(control) another error is not classified", () => {
    const err = new Error("RESOURCE_EXHAUSTED: too many requests");
    expect(
      nebiusQuotaError(err, { region: "eu-north1", machine_type: "x" }),
    ).toBe(err);
  });
});

describe("a cloud /home VM on Nebius whose start is given up on", () => {
  it("deletes any instance and the boot disk before it is marked stopped", async () => {
    vmRow = nebiusVm();
    await startUntilGivenUp();
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      public_ip: null,
      error: expect.stringMatching(
        /^could not start after 3 attempts: Error: RESOURCE_EXHAUSTED/,
      ),
    });
    const stopped = calls.indexOf("state stopped");
    expect(calls.indexOf("delete instance")).toBeGreaterThan(-1);
    expect(calls.indexOf("delete boot disk")).toBeGreaterThan(
      calls.indexOf("delete instance"),
    );
    expect(calls.indexOf("boot disk id cleared")).toBeGreaterThan(
      calls.indexOf("delete boot disk"),
    );
    expect(stopped).toBeGreaterThan(calls.indexOf("boot disk id cleared"));
    // nothing of a server that never became ready is saved
    expect(calls).not.toContain("save /home");
    expect(enqueued.filter((w) => w.action === "stop")).toEqual([]);
  });

  it("stays stopping, retried by stop work, while the disk delete fails", async () => {
    vmRow = nebiusVm();
    bootDiskDeleteError = new Error("disk is busy");
    await startUntilGivenUp();
    expect(calls).toContain("delete boot disk");
    expect(calls).not.toContain("boot disk id cleared");
    expect(calls).not.toContain("state stopped");
    expect(vmRow).toMatchObject({
      state: "stopping",
      desired_state: "stopped",
      error: expect.stringMatching(/^could not start after 3 attempts/),
    });
    const retry = enqueued.find((w) => w.action === "stop");
    expect(retry).toBeDefined();
    expect(retry.idempotency_key.startsWith(GAVE_UP_START_STOP_PREFIX)).toBe(
      true,
    );
    expect(stopWorkKeepsError(retry.idempotency_key)).toBe(true);
    expect(retry.not_before.valueOf()).toBeGreaterThan(Date.now());

    // the stop work deletes the disk, keeps the error, and only then
    // marks the VM stopped
    calls.length = 0;
    bootDiskDeleteError = undefined;
    await work("stop", retry.idempotency_key).catch(() => undefined);
    expect(calls).not.toContain("save /home");
    expect(calls).toContain("delete boot disk");
    expect(calls.indexOf("state stopped")).toBeGreaterThan(
      calls.indexOf("boot disk id cleared"),
    );
    expect(vmRow.state).toBe("stopped");
    expect(vmRow.error).toMatch(/^could not start after 3 attempts/);
  });

  it("(control) a Nebius VM with /home on its boot disk keeps the disk", async () => {
    vmRow = nebiusVm({ metadata: {} });
    await startUntilGivenUp();
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    expect(calls).not.toContain("delete boot disk");
    // its instance (if the start left one) is deleted as by its stops,
    // keeping the disks, before it is marked stopped
    expect(calls.indexOf("delete instance")).toBeGreaterThan(-1);
    expect(calls.indexOf("state stopped")).toBeGreaterThan(
      calls.indexOf("delete instance"),
    );
  });

  it("(control) Hyperstack has no separate disk: nothing more to delete", async () => {
    vmRow = nebiusVm({ provider: "hyperstack", region: "CANADA-1" });
    await startUntilGivenUp();
    expect(vmRow).toMatchObject({ state: "stopped", desired_state: "stopped" });
    expect(calls).not.toContain("delete boot disk");
  });

  it.each([
    ["hyperstack", "CANADA-1", {}],
    ["runpod", "US-TX-3", {}],
    ["hyperstack", "CANADA-1", { metadata: {} }],
  ])(
    "a given-up start on %s deletes the instance before the VM is marked stopped",
    async (provider, region, overrides) => {
      vmRow = nebiusVm({ provider, region, ...overrides });
      await startUntilGivenUp();
      expect(vmRow).toMatchObject({
        state: "stopped",
        desired_state: "stopped",
        public_ip: null,
      });
      // the provider's stop deletes the server (and it's not billed after)
      expect(calls.indexOf("provider stop")).toBeGreaterThan(-1);
      expect(calls.indexOf("state stopped")).toBeGreaterThan(
        calls.indexOf("provider stop"),
      );
      expect(calls).not.toContain("save /home");
    },
  );
});

describe("what a moved VM left where it was", () => {
  const cleanup = {
    provider: "nebius",
    region: "eu-north1",
    instance_id: "computeinstance-e00abc",
    instance_name: "cocalc-test-vm-1",
    boot_disk_name: "cocalc-test-vm-1-boot",
    boot_disk_provider_id: "computedisk-e00leak",
  };
  const moved = (overrides: any = {}) =>
    nebiusVm({
      region: "us-central1",
      state: "stopped",
      desired_state: "stopped",
      metadata: {
        ...nebiusVm().metadata,
        old_location_cleanup: cleanup,
      },
      ...overrides,
    });

  it("is deleted in the old region, and the cleanup forgotten", async () => {
    vmRow = moved();
    await work("cleanup_old_location");
    expect(deletedAt.map(({ what, region }) => [what, region])).toEqual([
      ["instance", "eu-north1"],
      ["boot disk", "eu-north1"],
    ]);
    const disk = deletedAt[1].vm;
    expect(disk).toMatchObject({
      provider: "nebius",
      region: "eu-north1",
      boot_disk_id: "cocalc-test-vm-1-boot",
      provider_instance_id: "computeinstance-e00abc",
    });
    expect(disk.metadata.runtime.diskIds.boot).toBe("computedisk-e00leak");
    expect(vmRow.metadata.old_location_cleanup).toBeUndefined();
    expect(vmRow).toMatchObject({ state: "stopped", region: "us-central1" });
  });

  it("a failure is retried later, leaving the VM's state and error alone", async () => {
    vmRow = moved({ error: null });
    bootDiskDeleteError = new Error("region unreachable");
    let thrown: any;
    try {
      await work("cleanup_old_location");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RetryableComputeWorkError);
    expect(thrown.failureState).toBeNull();
    expect(thrown.message).toMatch(/nebius eu-north1.*region unreachable/);
    expect(vmRow.metadata.old_location_cleanup).toEqual(cleanup);
    expect(vmRow).toMatchObject({ state: "stopped", error: null });
  });

  it("(control) back where it was, nothing is deleted", async () => {
    vmRow = moved({ region: "eu-north1" });
    await work("cleanup_old_location");
    expect(deletedAt).toEqual([]);
    expect(vmRow.metadata.old_location_cleanup).toBeUndefined();
  });

  it("the old VM has none of the new location's runtime", () => {
    const vm: any = moved({
      metadata: {
        ...moved().metadata,
        runtime: { diskIds: { boot: "computedisk-new" } },
      },
    });
    const old = oldLocationVm(vm, {
      ...cleanup,
      boot_disk_provider_id: undefined,
    } as any);
    expect(old.metadata.runtime).toBeUndefined();
    expect(old.metadata.provider_instance_name).toBe("cocalc-test-vm-1");
    expect(old.zone).toBeNull();
  });
});
