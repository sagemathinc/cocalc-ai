/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// TEST-ONLY SEAM: every Hyperstack path is blocked in code (see
// compute/providers/hyperstack-block); these tests exercise the logic behind
// the block, so they replace it here. The block's own tests don't.
jest.mock("@cocalc/server/compute/providers/hyperstack-block", () => ({
  HYPERSTACK_BLOCKED_UNTIL_FRESH_PROOF_FIXES: false,
  hyperstackBlocked: () => false,
}));

let mockCreateError: Error | undefined;
const mockAttach = jest.fn();
const mockCreate = jest.fn();
const mockStart = jest.fn();
const mockCreateVolume = jest.fn();
const mockStop = jest.fn();
const mockDeleteVolume = jest.fn();
let mockEnabled = true;
let mockVolumes: any[] = [];
let mockMachines: any[] | undefined;

jest.mock("@cocalc/cloud", () => {
  const actual = jest.requireActual("@cocalc/cloud");
  class HyperstackManagedVmCloud {
    async createHost(spec: any) {
      mockCreate(spec);
      if (mockCreateError) throw mockCreateError;
      return { provider: "hyperstack", instance_id: "1", ssh_user: "ubuntu" };
    }
    async attachVolume(opts: any) {
      return mockAttach(opts);
    }
    async startHost(runtime: any) {
      mockStart(runtime);
    }
    async createVolume(opts: any) {
      mockCreateVolume(opts);
      return {
        id: 9,
        name: opts.name,
        size: opts.size_gb,
        status: "available",
      };
    }
    async stopHost(runtime: any) {
      mockStop(runtime);
    }
    async deleteHost(runtime: any) {
      mockStop(runtime);
    }
    async deleteVolume(id: any) {
      mockDeleteVolume(id);
    }
  }
  return { ...actual, HyperstackManagedVmCloud };
});
let mockVolumeReads: any[][] | undefined;
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  getVolumes: async () => mockVolumeReads?.shift() ?? mockVolumes,
  getVirtualMachines: async () => [],
}));
jest.mock("./hyperstack-catalog", () => ({
  ...jest.requireActual("./hyperstack-catalog"),
  loadHyperstackMachines: async () => mockMachines,
  getHyperstackComputeSettings: async () => ({
    apiKey: "k",
    enabled: mockEnabled,
  }),
}));

import {
  hyperstackComputeProviderAdapter as adapter,
  hyperstackIngressProblem,
  hyperstackInstanceReplacementReason,
  hyperstackVolumeObservation,
  isHyperstackNoCapacityError,
} from "./hyperstack";
import { isComputeCapacityError } from "./types";

const creds = { apiKey: "k", prefix: "cocalc-vm" };
const rule = (port: number, extra: any = {}) => ({
  direction: "ingress",
  protocol: "tcp",
  port_range_min: port,
  port_range_max: port,
  ...extra,
});
const spec = {
  name: "cocalc-vm-x",
  region: "CANADA-1",
  metadata: { machine_type: "n3-A100x1" },
} as any;

beforeEach(() => {
  mockEnabled = true;
  for (const m of [mockStart, mockCreateVolume, mockStop, mockDeleteVolume]) {
    m.mockReset();
  }
  mockCreateError = undefined;
  mockCreate.mockReset();
  mockAttach.mockReset();
  mockVolumes = [];
  mockMachines = undefined;
});

describe("ingress", () => {
  it("accepts exactly tcp 22 and 443 (egress is free)", () => {
    expect(
      hyperstackIngressProblem([
        rule(22),
        rule(443),
        {
          direction: "egress",
          protocol: "any",
          port_range_min: 1,
          port_range_max: 65535,
        },
      ]),
    ).toBeUndefined();
  });

  it.each([
    [[rule(22), rule(443), rule(2222)], "unexpected ingress tcp 2222-2222"],
    [
      [rule(22), rule(443, { port_range_max: 450 })],
      "unexpected ingress tcp 443-450",
    ],
    [
      [rule(22), rule(443, { protocol: "udp" })],
      "unexpected ingress udp 443-443",
    ],
    [
      [rule(22, { direction: undefined }), rule(80)],
      "unexpected ingress tcp 80-80",
    ],
  ])("rejects %j", (rules, problem) => {
    expect(hyperstackIngressProblem(rules)).toBe(problem);
  });

  it.each([[[]], [undefined], [[rule(22)]]])(
    "accepts missing rules %j (Hyperstack applies them after the VM is ACTIVE)",
    (rules) => {
      expect(hyperstackIngressProblem(rules)).toBeUndefined();
    },
  );

  it("assertInstanceSecurity enforces it", async () => {
    const check = (security_rules) =>
      adapter.assertInstanceSecurity(
        { id: "v" } as any,
        { instance_id: "1", metadata: { security_rules } },
        {} as any,
        undefined,
      );
    await expect(check([rule(22), rule(3389)])).rejects.toThrow(
      "unexpected ingress tcp 3389-3389",
    );
    // the state of a freshly created VM, before its rules are applied
    await expect(check([])).resolves.toBeUndefined();
  });
});

describe("instanceReplacementReason", () => {
  const vm = { machine_type: "n3-A100x1" };
  it.each([
    [
      { machine_type: "n3-RTX-A6000x1", hyperstack_status: "ACTIVE" },
      "machine_type",
    ],
    [
      { machine_type: "n3-A100x1", hyperstack_status: "SHUTOFF" },
      "stopped_instance",
    ],
    [
      { machine_type: "n3-A100x1", hyperstack_status: "HIBERNATED" },
      "stopped_instance",
    ],
    [{ machine_type: "n3-A100x1", hyperstack_status: "ACTIVE" }, undefined],
  ])("%j -> %p", (metadata, reason) => {
    expect(hyperstackInstanceReplacementReason(vm, { metadata })).toBe(reason);
  });
});

describe("capacity", () => {
  it.each([
    "Insufficient stock for flavor n3-A100x1",
    "There is not enough resources available in this region",
    "Flavor is currently not available",
    "out of stock",
  ])("classifies %p", (message) => {
    expect(isHyperstackNoCapacityError(new Error(message))).toBe(true);
  });

  it("(control) other errors are not capacity", () => {
    expect(isHyperstackNoCapacityError(new Error("Invalid API key"))).toBe(
      false,
    );
  });

  it("a no-stock create error becomes a ComputeCapacityError", async () => {
    mockCreateError = new Error("Insufficient stock for flavor");
    const err = await adapter.cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(err.message).toBe("no capacity for n3-A100x1 in CANADA-1 right now");
  });

  it("a flavor the catalog shows out of stock fails before creating", async () => {
    mockMachines = [{ name: "n3-A100x1", region: "CANADA-1", in_stock: false }];
    const err = await adapter.cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("(control) other create errors pass through", async () => {
    mockCreateError = new Error("Invalid API key");
    await expect(adapter.cloud.createHost(spec, creds)).rejects.toThrow(
      "Invalid API key",
    );
  });
});

describe("volumes and the home device", () => {
  const volume: any = {
    provider_disk_id: "cocalc-vol-abc",
    region: "CANADA-1",
    metadata: {},
  };

  it("attaches by the volume's id and returns the reported device", async () => {
    mockVolumes = [
      { id: 57, name: "cocalc-vol-abc", size: 50, attachments: [] },
    ];
    mockAttach.mockResolvedValue({ device: "/dev/disk/by-id/virtio-abc" });
    await expect(
      adapter.volumes!.attachToRunningVm!(
        { provider_instance_id: "1211" } as any,
        volume,
        creds,
      ),
    ).resolves.toEqual({ device: "/dev/disk/by-id/virtio-abc" });
    expect(mockAttach).toHaveBeenCalledWith({
      instance_id: "1211",
      volume_id: 57,
    });
  });

  it("maps a volume to size and attached instances", () => {
    expect(
      hyperstackVolumeObservation({
        id: 57,
        name: "v",
        size: 50,
        status: "in-use",
        attachments: [{ instance_id: 1211 }],
      } as any),
    ).toEqual({
      id: "57",
      name: "v",
      size_gb: 50,
      status: "in-use",
      users: ["1211"],
    });
  });

  it("inspect is undefined for a missing volume", async () => {
    await expect(
      adapter.volumes!.inspect(volume, creds),
    ).resolves.toBeUndefined();
  });

  it("the home device is the recorded one, never a guess", () => {
    expect(
      adapter.homeVolumeDevicePath({
        ...volume,
        metadata: { attached_device: "/dev/disk/by-id/virtio-abc" },
      }),
    ).toBe("/dev/disk/by-id/virtio-abc");
    expect(() => adapter.homeVolumeDevicePath(volume)).toThrow(
      "has no recorded device path",
    );
    expect(() =>
      adapter.homeVolumeDevicePath({
        ...volume,
        metadata: { attached_device: "/dev/vdb; reboot" },
      }),
    ).toThrow("invalid managed VM volume device path");
  });

  it("refuses resize and pricing changes", async () => {
    await expect(
      adapter.volumes!.resize(volume, {} as any, creds),
    ).rejects.toThrow("can't be enlarged");
    await expect(
      adapter.setPricingModel({} as any, "spot", creds),
    ).rejects.toThrow("cannot change their pricing model");
  });
});

describe("capabilities", () => {
  it("are the design v3 values", () => {
    expect(adapter.capabilities).toMatchObject({
      supportsSpot: false,
      stopKeepsInstance: false,
      machineTypeChange: "replace-instance",
      pricingModelChange: "unsupported",
      bootDiskFixedByMachine: true,
      stopBeforeDelete: false,
      homeVolume: "required",
      homeVolumeAttach: "after-create",
      volumeResize: "unsupported",
      stoppedMachineChange: "any-machine-in-region",
      stoppedVmKeepsBootDisk: false,
      controllerSshIdentity: "per-vm",
      egressBilled: false,
      windowsSupported: false,
    });
  });
});

describe("absence needs two complete reads that agree", () => {
  afterEach(() => (mockVolumeReads = undefined));

  it("the inventory keeps a volume either read saw", async () => {
    mockVolumeReads = [
      [{ id: 1, name: "cocalc-vm-a" }],
      [{ id: 2, name: "cocalc-vm-b" }],
    ];
    const inventory = await adapter.listInventory!({
      includeVmName: () => true,
      includeDiskName: () => true,
    } as any);
    expect(inventory!.disks.map((d) => d.id).sort()).toEqual(["1", "2"]);
  });

  it("a volume missed by one read is found by the second, and deleted", async () => {
    mockVolumeReads = [
      [],
      [{ id: 7, name: "cocalc-vm-x", status: "available" }],
    ];
    const deleted: any[] = [];
    const cloud = adapter.cloud as any;
    const original = cloud.deleteVolume;
    cloud.deleteVolume = async (id: any) => deleted.push(id);
    try {
      await adapter.volumes!.delete(
        { provider_disk_id: "cocalc-vm-x" } as any,
        creds as any,
      );
    } finally {
      cloud.deleteVolume = original;
    }
    expect(deleted).toEqual([7]);
  });
});

describe("Hyperstack turned off (the adapter's backstop)", () => {
  const runtime = { provider: "hyperstack", instance_id: "1" } as any;
  const volume = {
    provider_disk_id: "cocalc-vol-x",
    region: "CANADA-1",
  } as any;
  const vm = { provider_instance_id: "1" } as any;

  it("create (incl. adoption), start, volume create and attach refuse before any provider call", async () => {
    mockEnabled = false;
    await expect(adapter.cloud.createHost(spec, creds)).rejects.toThrow(
      "Hyperstack is turned off",
    );
    expect(mockCreate).not.toHaveBeenCalled();
    await expect(adapter.cloud.startHost(runtime, creds)).rejects.toThrow(
      "Hyperstack is turned off",
    );
    expect(mockStart).not.toHaveBeenCalled();
    await expect(
      adapter.volumes.ensure(volume, { name: "v", size_gb: 10 } as any, creds),
    ).rejects.toThrow("Hyperstack is turned off");
    expect(mockCreateVolume).not.toHaveBeenCalled();
    mockVolumes = [{ id: 5, name: "cocalc-vol-x", size: 10 }];
    await expect(
      adapter.volumes.attachToRunningVm(vm, volume, creds),
    ).rejects.toThrow("Hyperstack is turned off");
    expect(mockAttach).not.toHaveBeenCalled();
  });

  it("stop and delete still work while it is off", async () => {
    mockEnabled = false;
    await adapter.deleteInstanceOnly(runtime, creds);
    await adapter.deleteVm(runtime, creds);
    expect(mockStop).toHaveBeenCalledTimes(2);
    mockVolumes = [{ id: 5, name: "cocalc-vol-x", size: 10 }];
    await adapter.volumes.delete(volume, creds);
    expect(mockDeleteVolume).toHaveBeenCalledWith(5);
  });

  it("(control) on: each entry point reaches the provider", async () => {
    await adapter.cloud.createHost(spec, creds);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await adapter.cloud.startHost(runtime, creds);
    expect(mockStart).toHaveBeenCalledTimes(1);
    await adapter.volumes.ensure(
      volume,
      { name: "v", size_gb: 10 } as any,
      creds,
    );
    expect(mockCreateVolume).toHaveBeenCalledTimes(1);
  });
});
