/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A cloud /home VM on Nebius keeps nothing when it stops (owner decision,
// Dec 16 2026): the stop saves /home, then deletes the instance AND its boot
// disk, and forgets the disk id. A disk that can't be deleted keeps the stop
// pending (retried), never a VM marked stopped. Other Nebius VMs keep their
// boot disk, as before.

let vmRow: any;
const calls: string[] = [];
let bootDiskDeleteError: Error | undefined;

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    if (patch.state) calls.push(`state ${patch.state}`);
    if ("public_ip" in patch && patch.public_ip == null)
      calls.push("address cleared");
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  clearComputeVmBootDiskId: async () => {
    calls.push("boot disk id cleared");
    const { diskIds: _d, ...runtime } = vmRow.metadata.runtime ?? {};
    vmRow = { ...vmRow, metadata: { ...vmRow.metadata, runtime } };
    return vmRow;
  },
  updateComputeVmProviderObservation: async () => vmRow,
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  stopProviderComputeVm: async () => {
    calls.push("provider stop");
  },
  detachNebiusComputeVmForIntentionalStop: async () => {
    calls.push("delete instance");
  },
  deleteProviderComputeBootDisk: async () => {
    calls.push("delete boot disk");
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
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => {
    calls.push("billing stopped");
  },
  closeDedicatedHostPurchaseSessionForAccount: async () => {
    calls.push("billing stopped");
  },
}));

import {
  handleComputeWork,
  RetryableComputeWorkError,
  stoppedVmHasNoBootDisk,
} from "./worker";

function nebiusVm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    machine_type: "1gpu-16vcpu-200gb",
    provider_instance_id: "computeinstance-e00abc",
    boot_disk_id: "cocalc-test-vm-1-boot",
    state: "ready",
    desired_state: "stopped",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 3,
    ssh_user: "user",
    public_ip: "1.2.3.4",
    home_volume_id: null,
    funding_mode: "account-prepaid",
    metadata: {
      cloud_home: true,
      temporary_home: true,
      runtime: { diskIds: { boot: "computedisk-e00boot" } },
    },
    ...overrides,
  };
}

const stopWork = () =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "stop",
    idempotency_key: "stop-1",
  } as any);

beforeEach(() => {
  calls.length = 0;
  bootDiskDeleteError = undefined;
});

describe("stopping a cloud /home VM on Nebius", () => {
  it("saves /home, then deletes the instance and its boot disk, and forgets the disk", async () => {
    vmRow = nebiusVm();
    await stopWork().catch(() => undefined); // billing is not set up here
    // (the server's deletion is recorded, and its address cleared, before
    // its hold on the volumes is released: a retry never tries to save
    // from a dead host)
    const order = [
      "save /home",
      "delete instance",
      "address cleared",
      "instance gone",
      "delete boot disk",
      "boot disk id cleared",
    ];
    const firsts = order.map((c) => calls.indexOf(c));
    expect(firsts.every((i) => i >= 0)).toBe(true);
    expect([...firsts].sort((a, b) => a - b)).toEqual(firsts);
    // no graceful stop: nothing on the instance is kept
    expect(calls).not.toContain("provider stop");
    expect(vmRow.metadata.runtime.diskIds).toBeUndefined();
    expect(vmRow.state).toBe("stopped");
  });

  it("keeps the stop pending, retryable, when the boot disk delete fails", async () => {
    vmRow = nebiusVm();
    bootDiskDeleteError = new Error("disk is busy");
    let thrown: unknown;
    try {
      await stopWork();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RetryableComputeWorkError);
    expect(`${(thrown as Error).message}`).toMatch(/boot disk.*disk is busy/);
    expect(calls).not.toContain("boot disk id cleared");
    expect(calls).not.toContain("state stopped");
    expect(vmRow.state).toBe("stopping");
    expect(vmRow.metadata.runtime.diskIds.boot).toBe("computedisk-e00boot");

    // the retry does not try to save /home from a deleted server, and
    // finishes the stop once the disk is gone
    calls.length = 0;
    bootDiskDeleteError = undefined;
    await stopWork().catch(() => undefined);
    expect(calls).not.toContain("save /home");
    expect(calls).toContain("delete boot disk");
    expect(calls).toContain("boot disk id cleared");
    expect(vmRow.state).toBe("stopped");
  });

  it("(control) a Nebius VM with /home on its boot disk keeps the disk", async () => {
    vmRow = nebiusVm({ metadata: { runtime: { diskIds: { boot: "d" } } } });
    await stopWork().catch(() => undefined);
    expect(calls).toContain("provider stop");
    expect(calls).toContain("delete instance");
    expect(calls).not.toContain("delete boot disk");
    expect(calls).not.toContain("boot disk id cleared");
    expect(calls).not.toContain("save /home");
    expect(vmRow.metadata.runtime.diskIds.boot).toBe("d");
  });

  it("(control) Hyperstack's stop deletes everything itself", async () => {
    vmRow = nebiusVm({ provider: "hyperstack", provider_instance_id: "42" });
    await stopWork().catch(() => undefined);
    expect(calls).toContain("save /home");
    expect(calls).toContain("provider stop");
    expect(calls).not.toContain("delete boot disk");
  });
});

describe("the orphan sweep", () => {
  it("expects no boot disk for a stopped cloud /home VM on Nebius", () => {
    const stopped = { state: "stopped", desired_state: "stopped" };
    expect(stoppedVmHasNoBootDisk(nebiusVm(stopped))).toBe(true);
    // starting: its new disk is expected
    expect(
      stoppedVmHasNoBootDisk(
        nebiusVm({ state: "stopped", desired_state: "running" }),
      ),
    ).toBe(false);
    expect(stoppedVmHasNoBootDisk(nebiusVm({ ...stopped, metadata: {} }))).toBe(
      false,
    );
    expect(
      stoppedVmHasNoBootDisk(nebiusVm({ ...stopped, home_volume_id: "v1" })),
    ).toBe(false);
  });
});
