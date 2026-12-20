/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Providers whose stop deletes the instance ("after-create" /home volumes):
// a running instance gets its volume attached and /home mounted over SSH
// with the exact device the provider reported, before readiness; and a start
// without capacity leaves the VM stopped with a clear error, not a loop.

const MOUNT_REACHED = "mount reached";
let mockCapabilities: Record<string, unknown> = {};
let vmRow: any;
const volumeRow: any = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "home",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  provider: "gcp",
  region: "us-west1",
  state: "ready",
  desired_state: "ready",
  ready_at: new Date(),
  metadata: {},
};
const calls: string[] = [];
const volumeUpdates: any[] = [];
const instanceUpdates: any[] = [];
let createError: Error | undefined;
let observed: any;

jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...mockCapabilities,
    }),
    effectiveVmCapabilities: (vm: any) =>
      actual.applyVmCapabilityOverrides(
        {
          ...actual.getManagedComputeProviderCapabilities(vm.provider),
          ...mockCapabilities,
        },
        vm,
      ),
  };
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
let mockGenerationEnded = false;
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
  computeInstanceGenerationEnded: async () => mockGenerationEnded,
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  updateComputeVmProviderObservation: async () => vmRow,
  setComputeVmProvisionFailures: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async (_vm: any, patch: any) => {
    instanceUpdates.push(patch);
  },
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));
let volumeLookups = 0;
let stopOnSecondVolumeLookup = false;
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => {
    volumeLookups += 1;
    // the readiness wait looks the volume up, then gives up at once when
    // the VM is no longer wanted running: no real SSH in this test
    if (stopOnSecondVolumeLookup && volumeLookups >= 2) {
      vmRow = { ...vmRow, desired_state: "stopped" };
    }
    return volumeRow;
  },
  updateComputeVolume: async (_id: string, patch: any) => {
    volumeUpdates.push(patch);
    return { ...volumeRow, ...patch };
  },
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
  deleteHostDns: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: async () => observed,
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    address: "1.2.3.4",
  }),
  createProviderComputeVm: async () => {
    calls.push("create");
    if (createError) throw createError;
    return { instance_id: "i-1", public_ip: "1.2.3.4" };
  },
  inspectProviderComputeVolume: async () => ({ users: [], size_gb: 50 }),
  ensureProviderComputeSshAccess: async () => undefined,
  stopProviderComputeVm: async () => undefined,
  releaseProviderComputePublicAddress: async () => undefined,
  attachProviderComputeHomeVolume: async () => {
    calls.push("attach");
    return "/dev/disk/by-id/virtio-abc";
  },
  mountProviderComputeHomeVolume: async (
    _vm: any,
    host: string,
    device: string,
  ) => {
    calls.push(`mount ${host} ${device}`);
    if (mountFails) throw new Error(MOUNT_REACHED);
  },
}));
// The readiness waits run inside the worker's SSH identity: recorded, and
// skipped (no real SSH in this test).
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => {
    calls.push("ssh readiness wait");
  },
}));
let mountFails = true;
let mockGrants: any[] = [];
const sshConfigSyncs: any[] = [];
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => mockGrants,
  updateComputeVmProjectAccessState: async () => undefined,
}));
jest.mock("@cocalc/server/projects/managed-vm-ssh-config", () => ({
  syncManagedVmProjectSshConfig: async (opts: any) => {
    sshConfigSyncs.push(opts);
    return { alias: opts.vm_name, changed: true };
  },
}));
// billing is covered elsewhere
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => {
    calls.push("billing stopped");
  },
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    calls.push("billing stopped");
  },
}));

import { handleComputeWork, noCapacityMessage } from "./worker";
import { ComputeCapacityError } from "./providers/types";

function vm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "gcp",
    region: "us-west1",
    zone: "us-west1-a",
    machine_type: "n2-standard-4",
    provider_instance_id: "i-1",
    state: "starting",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: volumeRow.id,
    funding_mode: "account-prepaid",
    metadata: {},
    ...overrides,
  };
}

const startWork = () =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "start",
    idempotency_key: "start-1",
  } as any);

beforeEach(() => {
  mockGenerationEnded = false;
  mountFails = true;
  mockGrants = [];
  sshConfigSyncs.length = 0;
  volumeLookups = 0;
  stopOnSecondVolumeLookup = false;
  mockCapabilities = {};
  calls.length = 0;
  volumeUpdates.length = 0;
  instanceUpdates.length = 0;
  createError = undefined;
  observed = {
    status: "running",
    instance: { instance_id: "i-1", public_ip: "1.2.3.4", metadata: {} },
  };
});

describe("stopping a VM", () => {
  it("points the projects' SSH config away from the released address", async () => {
    mockGrants = [
      {
        vm_id: "11111111-1111-4111-8111-111111111111",
        project_id: "44444444-4444-4444-8444-444444444444",
        ssh_public_key: "ssh-ed25519 AAAAproject",
        state: "ready",
        revoked_at: null,
        metadata: {},
      },
    ];
    vmRow = vm({
      state: "stopping",
      desired_state: "stopped",
      public_ip: "1.2.3.4",
      public_hostname: "vmd-x.example.test",
    });
    observed = { status: "missing" };
    await handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action: "stop",
      idempotency_key: "stop-1",
    } as any).catch(() => undefined); // billing is not set up here
    expect(sshConfigSyncs).toContainEqual(
      expect.objectContaining({
        hostname: "vmd-x.example.test",
        stopped: true,
        enabled: true,
      }),
    );
  });
});

describe("instance generations", () => {
  // seen on lite2b: a start after a failed one reused the failed instance's
  // row, so the UI counted "782m elapsed" from the old creation time
  it("begin anew after a generation whose instance ended", async () => {
    mockGenerationEnded = true;
    vmRow = vm({ instance_generation: 3, ready_at: null });
    observed = { status: "missing" };
    await startWork().catch(() => undefined);
    expect(vmRow.instance_generation).toBe(4);
  });

  it("(control) continue a generation still being provisioned", async () => {
    vmRow = vm({ instance_generation: 3, ready_at: null });
    observed = { status: "missing" };
    await startWork().catch(() => undefined);
    expect(vmRow.instance_generation).toBe(3);
  });
});

describe("an after-create /home volume", () => {
  it("is attached and mounted with the reported device once the bootstrap is done", async () => {
    mockCapabilities = { homeVolumeAttach: "after-create" };
    vmRow = vm();
    await expect(startWork()).rejects.toThrow(MOUNT_REACHED);
    // mounting while the bootstrap still runs would race it
    expect(calls).toEqual([
      "ssh readiness wait",
      "attach",
      "mount 1.2.3.4 /dev/disk/by-id/virtio-abc",
    ]);
    expect(volumeUpdates).toContainEqual(
      expect.objectContaining({
        attachment_state: "attached",
        metadata: expect.objectContaining({
          attached_device: "/dev/disk/by-id/virtio-abc",
        }),
      }),
    );
  });

  it("points the projects' SSH config at the new server's address", async () => {
    mockCapabilities = { homeVolumeAttach: "after-create" };
    mountFails = false;
    mockGrants = [
      {
        vm_id: vmRow?.id,
        project_id: "44444444-4444-4444-8444-444444444444",
        ssh_public_key: "ssh-ed25519 AAAAproject",
        state: "ready",
        revoked_at: null,
        metadata: {},
      },
    ];
    vmRow = vm({ public_hostname: "vmd-x.example.test" });
    await startWork().catch(() => undefined);
    expect(sshConfigSyncs).toContainEqual(
      expect.objectContaining({ hostname: "1.2.3.4", enabled: true }),
    );
  });

  it("(control) an in-spec volume is not attached or mounted over SSH", async () => {
    vmRow = vm();
    stopOnSecondVolumeLookup = true;
    await startWork().catch(() => undefined);
    expect(volumeLookups).toBeGreaterThanOrEqual(2);
    expect(calls).not.toContain("attach");
    expect(calls.some((c) => c.startsWith("mount"))).toBe(false);
  });
});

describe("no capacity at start", () => {
  it("leaves the VM stopped with a clear error, suggesting another machine", async () => {
    mockCapabilities = { stoppedMachineChange: "any-machine-in-region" };
    vmRow = vm({
      home_volume_id: null,
      state: "stopped",
      metadata: {
        billing: {
          stopped_rate: {
            hourly_cost_usd: "0.000000",
            pricing_snapshot: { version: 1, components: [] },
          },
        },
      },
    });
    observed = { status: "missing", instance: undefined };
    createError = new ComputeCapacityError("n3-A100x1", "CANADA-1");
    await startWork();
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      error:
        "no capacity in CANADA-1 for n3-A100x1 right now. Start it again later, or choose another machine type in us-west1.",
    });
    expect(instanceUpdates).toContainEqual(
      expect.objectContaining({
        deleted: true,
        terminal_reason: "no_capacity",
      }),
    );
  });

  it("(control) other errors still fail the work", async () => {
    vmRow = vm({ home_volume_id: null, state: "stopped" });
    observed = { status: "missing", instance: undefined };
    createError = new Error("provider exploded");
    await expect(startWork()).rejects.toThrow("provider exploded");
    expect(vmRow.desired_state).toBe("running");
  });

  it("suggests another machine only where a stopped VM can change to one", () => {
    const err = new ComputeCapacityError("m", "R");
    expect(
      noCapacityMessage({ provider: "gcp", region: "R" } as any, err),
    ).toBe("no capacity in R for m right now. Start it again later.");
  });
});
