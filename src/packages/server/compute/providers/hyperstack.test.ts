/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

let mockCreateError: Error | undefined;
const mockAttach = jest.fn();
const mockCreate = jest.fn();
let mockVolumes: any[] = [];
// volumes as read by id, and the ids deleted
const mockVolumesById = new Map<number, any>();
const mockDeletes: number[] = [];
// what each delete was told the volume must still be (checked by the cloud
// layer on every fresh read)
const mockDeleteExpected: any[] = [];
const mockVolumeCreates: any[] = [];
const mockVolumeUpdates: any[] = [];
jest.mock("../volume-db", () => ({
  updateComputeVolume: async (_id: string, patch: any) => {
    mockVolumeUpdates.push(patch);
    return undefined;
  },
}));
let mockPrefix = "cocalc-hs-abcdef";
let mockMachines: any[] | undefined;
const mockMachineLoads: any[] = [];
let mockStartError: Error | undefined;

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
    async startHost() {
      if (mockStartError) throw mockStartError;
    }
    async getVolume(id: number) {
      return mockVolumesById.get(id);
    }
    async createVolume(opts: any, _creds: any, hooks: any = {}) {
      // (as the real class: the attempt recorded right before the request)
      await hooks.beforeCreate?.();
      mockVolumeCreates.push(opts);
      return {
        id: 99,
        name: opts.name,
        size: opts.size_gb,
        status: "available",
        environment: { name: "cocalc-hs-abcdef-canada-1" },
        attachments: [],
      };
    }
    async deleteVolume(id: number, _creds: any, expected: any) {
      mockDeletes.push(id);
      mockDeleteExpected.push(expected);
    }
  }
  return { ...actual, HyperstackManagedVmCloud };
});
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  searchVolumes: async (search?: string) =>
    mockVolumes.filter((v) => !search || `${v.name}`.includes(search)),
  // (a read by id, fresh: the listed volume, or an authoritative 404)
  getVolume: async (id: number) => {
    const found =
      mockVolumesById.get(id) ?? mockVolumes.find((v) => v.id === id);
    if (!found) throw Object.assign(new Error("not found"), { status: 404 });
    return found;
  },
  getVirtualMachines: async () => [],
}));
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  getComputeVmConfig: async () => ({ environment: "production" }),
}));
jest.mock("./hyperstack-namespace", () => ({
  ...jest.requireActual("./hyperstack-namespace"),
  requireHyperstackNamespace: async () => ({
    namespace: mockPrefix.slice("cocalc-hs-".length),
    prefix: mockPrefix,
  }),
}));
jest.mock("./hyperstack-catalog", () => ({
  ...jest.requireActual("./hyperstack-catalog"),
  loadHyperstackMachines: async (opts: any) => {
    mockMachineLoads.push(opts);
    return mockMachines;
  },
  getHyperstackComputeSettings: async () => ({ apiKey: "k", enabled: true }),
}));

import {
  hyperstackComputeProviderAdapter as adapter,
  hyperstackIngressProblem,
  hyperstackInstanceReplacementReason,
  hyperstackVolumeObservation,
  isHyperstackNoCapacityError,
} from "./hyperstack";
import { isComputeCapacityError } from "./types";
import {
  ProviderVolumeObservedError,
  RetryableComputeWorkError,
  UNKNOWN_CREATE_OUTCOME_STATE,
} from "../retryable-error";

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
  mockCreateError = undefined;
  mockCreate.mockReset();
  mockAttach.mockReset();
  mockVolumes = [];
  mockVolumesById.clear();
  mockDeletes.length = 0;
  mockDeleteExpected.length = 0;
  mockVolumeCreates.length = 0;
  mockVolumeUpdates.length = 0;
  mockPrefix = "cocalc-hs-abcdef";
  mockMachines = undefined;
  mockMachineLoads.length = 0;
  mockStartError = undefined;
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
    expect(err.message).toBe(
      "no capacity in Hyperstack CANADA-1 for n3-A100x1 right now (Insufficient stock for flavor)",
    );
    expect(err.provider).toBe("hyperstack");
  });

  it("a flavor out of stock now (read live, not cached) fails before creating", async () => {
    mockMachines = [{ name: "n3-A100x1", region: "CANADA-1", in_stock: false }];
    const err = await adapter.cloud.createHost(spec, creds).catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(err.message).toMatch(/none in stock/);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockMachineLoads).toEqual([{ fresh: true }]);
  });

  it("a server that went into ERROR at start is no capacity, not a retry loop", async () => {
    mockStartError = Object.assign(new Error("Hyperstack VM 7 is in ERROR"), {
      code: "hyperstack_instance_failed",
    });
    const err = await adapter.cloud
      .startHost(
        {
          provider: "hyperstack",
          instance_id: "7",
          zone: "NORWAY-1",
          metadata: { machine_type: "n3-RTX-A4000x1" },
        } as any,
        creds,
      )
      .catch((e) => e);
    expect(isComputeCapacityError(err)).toBe(true);
    expect(err.message).toBe(
      "no capacity in Hyperstack NORWAY-1 for n3-RTX-A4000x1 right now (the new server went into ERROR)",
    );
  });

  it("(control) other start errors pass through", async () => {
    mockStartError = new Error("Hyperstack VM 7 is not active yet");
    await expect(
      adapter.cloud.startHost({ instance_id: "7" } as any, creds),
    ).rejects.toThrow("not active yet");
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
    desired_size_gb: 50,
    metadata: {},
  };

  it("attaches by the volume's id and returns the reported device", async () => {
    mockVolumes = [
      {
        id: 57,
        name: "cocalc-vol-abc",
        size: 50,
        status: "available",
        environment: { name: "cocalc-vm-canada-1" },
        attachments: [],
      },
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
      instance_name: undefined,
      volume_id: 57,
      volume_name: "cocalc-vol-abc",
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

  it("a volume of the same name in another environment is not this row's", async () => {
    mockVolumes = [
      {
        id: 58,
        name: "cocalc-vol-abc",
        size: 50,
        environment: { name: "other-deployment-canada-1" },
        attachments: [],
      },
    ];
    await expect(
      adapter.volumes!.inspect(volume, creds),
    ).resolves.toBeUndefined();
    await expect(
      adapter.volumes!.attachToRunningVm!(
        { provider_instance_id: "1211" } as any,
        volume,
        creds,
      ),
    ).rejects.toThrow("is missing");
    expect(mockAttach).not.toHaveBeenCalled();
  });

  it("two of the same name in this environment are refused, not guessed", async () => {
    const one = {
      name: "cocalc-vol-abc",
      size: 50,
      environment: { name: "cocalc-vm-canada-1" },
      attachments: [],
    };
    mockVolumes = [
      { id: 57, ...one },
      { id: 59, ...one },
    ];
    await expect(adapter.volumes!.inspect(volume, creds)).rejects.toThrow(
      "more than once",
    );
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
      homeVolume: "recommended",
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

describe("each site's own namespace on a shared Hyperstack account", () => {
  it("the context's prefix is this site's Hyperstack namespace; a VM is identified by the name recorded on its row, never a recomputed prefix", async () => {
    const { creds } = (await adapter.getContext!("CANADA-1")) as any;
    expect(creds.prefix).toBe("cocalc-hs-abcdef");
    expect(creds.namePrefix).toBeUndefined();
    expect(
      adapter.runtimeMetadata({
        metadata: { provider_instance_name: "cocalc-vm-0123" },
      } as any),
    ).toEqual({ instance_name: "cocalc-vm-0123" });
  });

  it("two sites (abcdef, abcdefg) on one account: neither finds, attaches or deletes the other's volume", async () => {
    mockPrefix = "cocalc-hs-abcdef";
    const a = (await adapter.getContext!("CANADA-1")).creds as any;
    mockPrefix = "cocalc-hs-abcdefg";
    const b = (await adapter.getContext!("CANADA-1")).creds as any;
    const volume: any = {
      provider_disk_id: "cocalc-vol-shared-name",
      region: "CANADA-1",
      desired_size_gb: 50,
      metadata: {},
    };
    const onlyIn = (environment: string) => [
      {
        id: 61,
        name: "cocalc-vol-shared-name",
        size: 50,
        status: "available",
        environment: { name: environment },
        attachments: [],
      },
    ];
    // each direction: only the owner finds it; the other neither finds,
    // attaches nor deletes it
    for (const [owner, other, environment] of [
      [a, b, "cocalc-hs-abcdef-canada-1"],
      [b, a, "cocalc-hs-abcdefg-canada-1"],
    ] as const) {
      mockVolumes = onlyIn(environment);
      await expect(
        adapter.volumes!.inspect(volume, owner),
      ).resolves.toMatchObject({ id: "61" });
      await expect(
        adapter.volumes!.inspect(volume, other),
      ).resolves.toBeUndefined();
      await expect(adapter.volumes!.delete(volume, other)).rejects.toThrow(
        "not taken as deleted",
      );
      await expect(
        adapter.volumes!.attachToRunningVm!(
          { provider_instance_id: "1211" } as any,
          volume,
          other,
        ),
      ).rejects.toThrow("is missing");
    }
    expect(mockAttach).not.toHaveBeenCalled();
    expect(mockDeletes).toEqual([]);
  });
});

describe("volume delete and inspect go by the recorded Hyperstack id", () => {
  const creds = { apiKey: "k", prefix: "cocalc-hs-abcdef" } as any;
  const row = (id?: number): any => ({
    provider_disk_id: "cocalc-vol-x",
    region: "CANADA-1",
    metadata: id ? { provider: { id: String(id) } } : {},
  });
  const ours = (id: number) => ({
    id,
    name: "cocalc-vol-x",
    size: 50,
    environment: { name: "cocalc-hs-abcdef-canada-1" },
    attachments: [],
  });

  it("a volume missing from the name search but present by id is deleted by id", async () => {
    mockVolumes = [];
    mockVolumesById.set(77, ours(77));
    await adapter.volumes!.delete(row(77), creds);
    expect(mockDeletes).toEqual([77]);
    await expect(
      adapter.volumes!.inspect(row(77), creds),
    ).resolves.toMatchObject({
      id: "77",
    });
  });

  it("a recorded id that is now some other volume refuses: nothing deleted", async () => {
    mockVolumesById.set(77, { ...ours(77), name: "someone-else" });
    await expect(adapter.volumes!.delete(row(77), creds)).rejects.toThrow(
      "is no longer",
    );
    expect(mockDeletes).toEqual([]);
  });

  it("a recorded id that reads as gone is done (deleted by id), with no delete call", async () => {
    await adapter.volumes!.delete(row(77), creds);
    expect(mockDeletes).toEqual([]);
  });

  it("no recorded id and not found by name: the delete refuses, so the worker never marks it deleted", async () => {
    mockVolumes = [];
    await expect(adapter.volumes!.delete(row(), creds)).rejects.toThrow(
      "it is not taken as deleted",
    );
    expect(mockDeletes).toEqual([]);
  });

  it("by recorded id: the delete is told the volume's name, rechecked on each read", async () => {
    mockVolumesById.set(77, ours(77));
    await adapter.volumes!.delete(row(77), creds);
    expect(mockDeleteExpected).toEqual([{ name: "cocalc-vol-x" }]);
  });
});

describe("a volume whose create succeeded but whose id was never recorded (the hub stopped right after)", () => {
  const creds = { apiKey: "k", prefix: "cocalc-hs-abcdef" } as any;
  // the row as the worker left it: no recorded id
  const row: any = {
    provider_disk_id: "cocalc-vol-x",
    region: "CANADA-1",
    desired_size_gb: 50,
    metadata: {},
  };
  const made = (extra: any = {}) => ({
    id: 88,
    name: "cocalc-vol-x",
    size: 50,
    status: "available",
    environment: { name: "cocalc-hs-abcdef-canada-1" },
    attachments: [],
    ...extra,
  });

  it("reconciliation: the volume it made is found, through the adoption checks (read fresh by id)", async () => {
    mockVolumes = [made()];
    await expect(adapter.volumes!.inspect(row, creds)).resolves.toMatchObject({
      id: "88",
      size_gb: 50,
    });
  });

  it.each([
    ["larger than the row's size", { size: 100 }],
    [
      "attached to a server",
      {
        status: "in-use",
        attachments: [{ instance_id: 5, status: "ATTACHED" }],
      },
    ],
  ])(
    "reconciliation: a same-named volume %s is refused, never recorded as this row's",
    async (_what, extra) => {
      mockVolumes = [made(extra)];
      await expect(adapter.volumes!.inspect(row, creds)).rejects.toThrow(
        "was not adopted",
      );
    },
  );

  it.each([
    ["creating", "is adopted once available"],
    ["reserved", "is adopted once available"],
    ["error", "not free"],
    ["deleting", "not free"],
    [undefined, "not free"],
  ])(
    "reconciliation: a volume of this name in state %s is never recorded as this row's (no ready write)",
    async (status, message) => {
      mockVolumes = [made({ status })];
      await expect(adapter.volumes!.inspect(row, creds)).rejects.toThrow(
        message,
      );
    },
  );

  it("reconciliation: the list and a fresh read by id disagree (size): refused", async () => {
    mockVolumes = [made()];
    mockVolumesById.set(88, made({ size: 100 }));
    await expect(adapter.volumes!.inspect(row, creds)).rejects.toThrow(
      "was not adopted",
    );
  });

  it("the no-id delete: only through the adoption checks, and the delete is told name AND size to recheck on each read", async () => {
    mockVolumes = [made()];
    await adapter.volumes!.delete(row, creds);
    expect(mockDeletes).toEqual([88]);
    expect(mockDeleteExpected).toEqual([{ name: "cocalc-vol-x", size_gb: 50 }]);
  });

  it("the no-id delete of a same-named volume of another size: refused, nothing deleted", async () => {
    mockVolumes = [made({ size: 100 })];
    await expect(adapter.volumes!.delete(row, creds)).rejects.toThrow(
      "was not adopted",
    );
    expect(mockDeletes).toEqual([]);
  });

  it("the retry of the create adopts the volume it made: no second create", async () => {
    mockVolumes = [made()];
    const cloud = jest.requireActual("@cocalc/cloud/hyperstack/managed-vm");
    const adopted = await cloud.adoptableVolume(
      { name: "cocalc-vol-x", size_gb: 50 },
      "cocalc-hs-abcdef-canada-1",
    );
    expect(adopted?.id).toBe(88);
  });

  it("a malformed list page is an error, not an empty page: nothing deleted", async () => {
    const client = jest.requireMock("@cocalc/cloud/hyperstack/client") as any;
    const real = client.searchVolumes;
    client.searchVolumes = async () => {
      throw new Error("Hyperstack returned a volume list page without volumes");
    };
    try {
      await expect(adapter.volumes!.delete(row, creds)).rejects.toThrow(
        "page without volumes",
      );
    } finally {
      client.searchVolumes = real;
    }
    expect(mockDeletes).toEqual([]);
  });
});

describe("a create whose outcome was never recorded is resolved before any new create", () => {
  const creds = { apiKey: "k", prefix: "cocalc-hs-abcdef" } as any;
  const spec = { name: "cocalc-vol-y", size_gb: 50 } as any;
  const row = (attemptedAgoMs?: number): any => ({
    id: "vol-row",
    provider_disk_id: "cocalc-vol-y",
    region: "CANADA-1",
    desired_size_gb: 50,
    metadata:
      attemptedAgoMs == null
        ? {}
        : {
            provider_create_attempt: {
              op: "create",
              at: new Date(Date.now() - attemptedAgoMs).toISOString(),
            },
          },
  });
  // (the generic layer's record of the attempt: when, relative to creates)
  const recorded: number[] = [];
  const beforeCreate = async () => {
    recorded.push(mockVolumeCreates.length);
  };
  beforeEach(() => {
    recorded.length = 0;
  });
  const made = {
    id: 90,
    name: "cocalc-vol-y",
    size: 50,
    status: "available",
    environment: { name: "cocalc-hs-abcdef-canada-1" },
    attachments: [],
  };

  it("a first create (no earlier attempt recorded): the attempt is recorded immediately before it, and it creates once", async () => {
    await adapter.volumes!.ensure(row(), spec, creds, beforeCreate);
    expect(mockVolumeUpdates).toEqual([]);
    expect(mockVolumeCreates).toHaveLength(1);
    // (recorded once, when no create had been sent yet)
    expect(recorded).toEqual([0]);
  });

  it("an attempt that can't be recorded: nothing is created", async () => {
    await expect(
      adapter.volumes!.ensure(row(), spec, creds, async () => {
        throw new Error("nothing was created");
      }),
    ).rejects.toThrow("nothing was created");
    expect(mockVolumeCreates).toEqual([]);
  });

  it("an earlier attempt, recent, and nothing found yet: deferred as a bounded pending create; nothing created, no attempt recorded", async () => {
    const err = await adapter
      .volumes!.ensure(row(60_000), spec, creds, beforeCreate)
      .catch((e) => e);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    expect(`${err.message}`).toMatch("has no known outcome yet");
    expect(err.pending).toEqual({
      state: UNKNOWN_CREATE_OUTCOME_STATE,
      deadline_ms: 60 * 60_000,
      op: "create",
    });
    expect(mockVolumeCreates).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("an earlier attempt that did make the volume: adopted (through the adoption checks), no second create", async () => {
    mockVolumes = [made];
    await expect(
      adapter.volumes!.ensure(row(60_000), spec, creds, beforeCreate),
    ).resolves.toMatchObject({ id: "90" });
    expect(mockVolumeCreates).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("an earlier attempt long enough ago, still nothing found: created", async () => {
    await adapter.volumes!.ensure(row(11 * 60_000), spec, creds, beforeCreate);
    expect(mockVolumeCreates).toHaveLength(1);
    expect(recorded).toEqual([0]);
  });
});

describe("a volume still settling is pending, not failed (the work is retried)", () => {
  const creds = { apiKey: "k", prefix: "cocalc-hs-abcdef" } as any;
  const row: any = {
    id: "vol-row",
    provider_disk_id: "cocalc-vol-z",
    region: "CANADA-1",
    desired_size_gb: 50,
    metadata: {},
  };
  const made = (status: string) => ({
    id: 91,
    name: "cocalc-vol-z",
    size: 50,
    status,
    environment: { name: "cocalc-hs-abcdef-canada-1" },
    attachments: [],
  });

  it.each(["creating", "reserved"])(
    "%s: inspect, ensure and delete throw a retryable error that leaves the volume as it is",
    async (status) => {
      // (each bounded: 1 hour to create or adopt it, 24 hours to delete it)
      for (const [call, deadline] of [
        [() => adapter.volumes!.inspect(row, creds), 60 * 60_000],
        [
          () =>
            adapter.volumes!.ensure(
              row,
              { name: "cocalc-vol-z", size_gb: 50 } as any,
              creds,
              async () => {
                throw new Error("no create may be attempted while pending");
              },
            ),
          60 * 60_000,
        ],
        [() => adapter.volumes!.delete(row, creds), 24 * 60 * 60_000],
      ] as const) {
        mockVolumes = [made(status)];
        const err = await call().catch((e) => e);
        expect(err).toBeInstanceOf(RetryableComputeWorkError);
        expect(err.failureState).toBeNull();
        expect(err.retryAt.valueOf()).toBeGreaterThan(Date.now());
        expect(err.pending).toEqual({
          state: status,
          deadline_ms: deadline,
          op: deadline === 24 * 60 * 60_000 ? "delete" : "create",
        });
      }
      expect(mockVolumeCreates).toEqual([]);
      expect(mockDeletes).toEqual([]);
    },
  );

  it("(control) an error state is a refusal, not retryable", async () => {
    mockVolumes = [made("error")];
    const err = await adapter.volumes!.inspect(row, creds).catch((e) => e);
    expect(err).not.toBeInstanceOf(RetryableComputeWorkError);
    expect(`${err}`).toMatch("not free");
  });

  it("an earlier create with no known outcome: retryable, at the end of its window", async () => {
    const attempted = Date.now() - 60_000;
    const err = await adapter
      .volumes!.ensure(
        {
          ...row,
          metadata: {
            provider_create_attempt: {
              op: "create",
              at: new Date(attempted).toISOString(),
            },
          },
        },
        { name: "cocalc-vol-z", size_gb: 50 } as any,
        creds,
        async () => {
          throw new Error("no create may be attempted while deferred");
        },
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(RetryableComputeWorkError);
    expect(err.failureState).toBeNull();
    expect(err.retryAt.valueOf()).toBe(attempted + 10 * 60_000);
    expect(mockVolumeCreates).toEqual([]);
  });
});

describe("the strict read a settlement needs", () => {
  const creds = { apiKey: "k", prefix: "cocalc-hs-abcdef" } as any;
  const row: any = {
    provider_disk_id: "cocalc-vol-s",
    region: "CANADA-1",
    metadata: {},
  };
  const absent = () => adapter.volumes!.settlementAbsent!(row);

  it("no volume of the name in the complete list: absent", async () => {
    mockVolumes = [
      { id: 1, name: "cocalc-vol-other", environment: { name: "e" } },
    ];
    await expect(absent()).resolves.toBe(true);
  });

  it.each([
    ["in another site's environment", { environment: { name: "other-env" } }],
    ["with no environment at all", {}],
    ["differing only in case", { name: "COCALC-VOL-S" }],
    ["padded with whitespace", { name: " cocalc-vol-s " }],
    ["shortened by the provider", { name: "cocalc-vol" }],
    ["with a suffix appended", { name: "cocalc-vol-s-clone" }],
  ])("a volume of the name %s: present (blocks)", async (_what, extra) => {
    mockVolumes = [{ id: 2, name: "cocalc-vol-s", ...extra }];
    await expect(absent()).resolves.toBe(false);
  });

  it.each([
    ["no name", null],
    ["a number", 42],
    ["whitespace only", "   "],
    ["padded", " cocalc-vol-s"],
    ["upper case", "COCALC-VOL-S"],
  ])(
    "a target name that is %s: refused before any read, never absent",
    async (_what, name) => {
      await expect(
        adapter.volumes!.settlementAbsent!({ ...row, provider_disk_id: name }),
      ).rejects.toThrow("can't be proved absent");
    },
  );

  it("an incomplete or malformed list: refused, never taken as absent", async () => {
    const client = jest.requireMock("@cocalc/cloud/hyperstack/client") as any;
    const real = client.searchVolumes;
    client.searchVolumes = async () => {
      throw new Error("Hyperstack returned an incomplete volumes list");
    };
    try {
      await expect(absent()).rejects.toThrow("incomplete");
    } finally {
      client.searchVolumes = real;
    }
  });
});

describe("a volume of this row's name or id that can't be used is a report, kept by the worker", () => {
  const creds = { apiKey: "k", prefix: "cocalc-hs-abcdef" } as any;
  const spec = { name: "cocalc-vol-o", size_gb: 50 } as any;
  const row = (metadata: any = {}): any => ({
    id: "vol-o",
    provider_disk_id: "cocalc-vol-o",
    region: "CANADA-1",
    desired_size_gb: 50,
    metadata,
  });
  const volume = (extra: any = {}) => ({
    id: 456,
    name: "cocalc-vol-o",
    size: 50,
    status: "available",
    environment: { name: "cocalc-hs-abcdef-canada-1" },
    attachments: [],
    ...extra,
  });
  const noCreate = async () => {
    throw new Error("no create may be attempted");
  };

  it.each([
    ["in state error", [volume({ status: "error" })], "error"],
    ["in state deleting", [volume({ status: "deleting" })], "deleting"],
    ["at another size", [volume({ size: 60 })], "elsewhere or another size"],
    ["twice", [volume(), volume({ id: 457 })], "more than one of the name"],
  ])(
    "found %s: an observation (state and id), nothing created",
    async (_what, volumes, state) => {
      mockVolumes = volumes;
      for (const v of volumes) mockVolumesById.set(v.id, v);
      const err = await adapter
        .volumes!.ensure(row(), spec, creds, noCreate)
        .catch((e) => e);
      expect(err).toBeInstanceOf(ProviderVolumeObservedError);
      expect(err.observed).toMatchObject({ state, id: "456" });
      expect(mockVolumeCreates).toEqual([]);
    },
  );

  it("found but not readable again as this one: an observation", async () => {
    mockVolumes = [volume()];
    mockVolumesById.set(456, volume({ name: "someone-else" }));
    const err = await adapter
      .volumes!.ensure(row(), spec, creds, noCreate)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderVolumeObservedError);
    expect(err.observed).toMatchObject({
      state: "not readable again",
      id: "456",
    });
  });

  it("the recorded id now holds another volume: an observation", async () => {
    mockVolumesById.set(456, volume({ name: "cocalc-vol-other" }));
    const err = await adapter
      .volumes!.inspect(row({ provider: { id: "456" } }), creds)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderVolumeObservedError);
    expect(err.observed).toMatchObject({
      state: "recorded id holds another volume",
      id: "456",
      name: "cocalc-vol-other",
    });
  });

  it("(control) nothing of the name: no observation, created", async () => {
    const err = await adapter
      .volumes!.ensure(row(), spec, creds, async () => {})
      .catch((e) => e);
    expect(err).not.toBeInstanceOf(Error);
    expect(mockVolumeCreates).toHaveLength(1);
  });
});

describe("the observation of a Hyperstack volume", () => {
  it("attachments that aren't a list are read as none", () => {
    expect(
      hyperstackVolumeObservation({
        id: 1,
        name: "cocalc-vol-a",
        size: 10,
        status: "available",
        attachments: { instance_id: 5 },
      } as any),
    ).toMatchObject({ id: "1", users: [] });
  });
});
