/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack managed VMs against an in-memory fake of the Hyperstack API.

import { execFileSync } from "node:child_process";

type FakeVm = {
  id: number;
  name: string;
  status: string;
  floating_ip?: string;
  fixed_ip?: string;
  environment: { name: string };
  flavor: { name: string };
  image: { name: string };
  security_rules: any[];
  volume_attachments?: any[];
};
type FakeVolume = {
  id: number;
  name: string;
  status: string;
  size: number;
  environment: { name: string };
  // polls left before a "reserved" volume becomes available (-1: never)
  reservedPolls?: number;
};

const mockState = {
  vms: new Map<number, FakeVm>(),
  envs: [] as { name: string }[],
  keys: [] as { name: string; public_key: string }[],
  calls: [] as string[],
  nextId: 100,
  created: [] as any[],
  volumes: new Map<number, FakeVolume>(),
  instantDelete: true,
  // VM deletes that happened while a volume was still attached
  deletedWithVolume: [] as number[],
  // volumes a read by id reports as missing (an inconclusive read)
  volumeReadMissing: new Set<number>(),
  // a detach leaves the VM still reporting the attachment (stale detail)
  detachKeepsVmAttachment: false,
  // a volume another create made between the pre-check and this create
  createVolumeRace: undefined as FakeVolume | undefined,
  // scripted replies to GET VM / GET volume, consumed in order (a function
  // returns the reply or throws)
  vmReplies: [] as Array<(id: number) => any>,
  volumeReplies: [] as Array<(id: number) => any>,
};
// (Hyperstack answers a missing resource with HTTP 404)
const notFound = () =>
  Object.assign(new Error("Virtual machine not_found"), { status: 404 });

jest.mock("../hyperstack/client", () => ({
  getEnvironments: async () => mockState.envs,
  createEnvironment: async ({ name }: { name: string }) => {
    mockState.calls.push(`createEnvironment ${name}`);
    mockState.envs.push({ name });
  },
  getKeyPairs: async () => mockState.keys,
  importKeyPair: async (key: any) => {
    mockState.calls.push(`importKeyPair ${key.name}`);
    mockState.keys.push(key);
  },
  getImages: async () => [
    {
      type: "Ubuntu",
      region_name: "CANADA-1",
      images: [
        { name: "Ubuntu Server 22.04 LTS", version: "22.04" },
        { name: "Ubuntu Server 24.04 LTS", version: "24.04" },
        {
          name: "Ubuntu Server 24.04 LTS R570 CUDA 12.8",
          version: "24.04 cuda 12.8",
        },
      ],
    },
  ],
  getVirtualMachines: async () => [...mockState.vms.values()],
  getVirtualMachine: async (id: number) => {
    const scripted = mockState.vmReplies.shift();
    if (scripted) return scripted(id);
    const vm = mockState.vms.get(id);
    if (!vm) throw notFound();
    return vm;
  },
  createVirtualMachines: async (params: any) => {
    mockState.calls.push(`createVirtualMachines ${params.name}`);
    mockState.created.push(params);
    const vm: FakeVm = {
      id: mockState.nextId++,
      name: params.name,
      status: "CREATING",
      environment: { name: params.environment_name },
      flavor: { name: params.flavor_name },
      image: { name: params.image_name },
      security_rules: params.security_rules,
      volume_attachments: [],
    };
    mockState.vms.set(vm.id, vm);
    return [vm];
  },
  startVirtualMachine: async (id: number) => {
    mockState.calls.push(`start ${id}`);
    // a shut-off VM keeps its address
    mockState.vms.get(id)!.status = "ACTIVE";
  },
  restoreHibernatedVirtualMachine: async (id: number) => {
    mockState.calls.push(`restore ${id}`);
    // as observed live: a restored VM comes back without its address
    Object.assign(mockState.vms.get(id)!, {
      status: "ACTIVE",
      floating_ip: "",
    });
  },
  attachPublicIP: async (id: number) => {
    mockState.calls.push(`attachPublicIP ${id}`);
  },
  deleteVirtualMachine: async (id: number) => {
    mockState.calls.push(`delete ${id}`);
    if (!mockState.vms.has(id)) throw notFound();
    const vm = mockState.vms.get(id)!;
    if (
      (vm.volume_attachments ?? []).length > 0 ||
      [...mockState.volumes.values()].some((v) => v.status === "in-use")
    ) {
      mockState.deletedWithVolume.push(id);
    }
    if (mockState.instantDelete) mockState.vms.delete(id);
    else mockState.vms.get(id)!.status = "DELETING";
  },
  getVolume: async (id: number) => {
    const scripted = mockState.volumeReplies.shift();
    if (scripted) return scripted(id);
    if (mockState.volumeReadMissing.has(id)) throw notFound();
    const v = mockState.volumes.get(id);
    if (!v) throw notFound();
    if (v.status === "reserved" && v.reservedPolls != null) {
      if (v.reservedPolls === 0) v.status = "available";
      else if (v.reservedPolls > 0) v.reservedPolls -= 1;
    }
    return { ...v };
  },
  searchVolumes: async (search: string) =>
    [...mockState.volumes.values()]
      .filter((v) => v.name.toLowerCase().includes(search.toLowerCase()))
      .map((v) => ({ ...v })),
  getVolumes: async () => {
    for (const v of mockState.volumes.values()) {
      if (v.status === "reserved" && v.reservedPolls != null) {
        if (v.reservedPolls === 0) v.status = "available";
        else if (v.reservedPolls > 0) v.reservedPolls -= 1;
      }
    }
    return [...mockState.volumes.values()].map((v) => ({ ...v }));
  },
  createVolume: async (params: any) => {
    mockState.calls.push(`createVolume ${params.name} ${params.size}`);
    if (mockState.createVolumeRace) {
      const raced = mockState.createVolumeRace;
      mockState.createVolumeRace = undefined;
      mockState.volumes.set(raced.id, raced);
      throw new Error("volume already exists");
    }
    const v: FakeVolume = {
      id: mockState.nextId++,
      name: params.name,
      status: "available",
      size: params.size,
      environment: { name: params.environment_name },
    };
    mockState.volumes.set(v.id, v);
    return { ...v };
  },
  attachVolume: async ({ virtual_machine_id, volume_ids }: any) => {
    mockState.calls.push(`attach ${virtual_machine_id} ${volume_ids}`);
    const vm = mockState.vms.get(virtual_machine_id)!;
    return volume_ids.map((volume_id: number) => {
      mockState.volumes.get(volume_id)!.status = "in-use";
      const device = `/dev/disk/by-id/virtio-${volume_id}-serial`;
      vm.volume_attachments = [
        ...(vm.volume_attachments ?? []),
        { volume: { id: volume_id }, device, status: "ATTACHED" },
      ];
      return { volume_id, instance_id: virtual_machine_id, device };
    });
  },
  detachVolume: async ({ virtual_machine_id, volume_ids }: any) => {
    mockState.calls.push(`detach ${virtual_machine_id} ${volume_ids}`);
    const vm = mockState.vms.get(virtual_machine_id);
    for (const volume_id of volume_ids) {
      const v = mockState.volumes.get(volume_id)!;
      v.status = "reserved";
      v.reservedPolls ??= 1;
      if (vm && !mockState.detachKeepsVmAttachment) {
        vm.volume_attachments = (vm.volume_attachments ?? []).filter(
          (a: any) => a.volume?.id !== volume_id,
        );
      }
    }
  },
  deleteVolume: async (id: number) => {
    mockState.calls.push(`deleteVolume ${id}`);
    mockState.volumes.delete(id);
  },
}));

import { getHyperstackConfig, setHyperstackConfig } from "../hyperstack/config";
import {
  HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS,
  HYPERSTACK_MANAGED_VM_START_WAIT_MS,
  HYPERSTACK_MANAGED_VOLUME_WAIT_MS,
  HyperstackInstanceFailedError,
  HyperstackManagedVmCloud,
  hyperstackInstanceIsUnusable,
  hyperstackManagedRemoteInstance,
  hyperstackManagedStatus,
  inertSshPublicKey,
} from "../hyperstack/managed-vm";
import { selectUbuntuImage } from "../hyperstack/shared";

const creds = { apiKey: "test-key", prefix: "cocalc-vm" };
const cloud = new HyperstackManagedVmCloud();
const spec = (overrides: any = {}) =>
  ({
    name: "cocalc-vm-0123456789abcdef01234567",
    region: "CANADA-1",
    cpu: 8,
    ram_gb: 32,
    disk_gb: 100,
    disk_type: "ssd",
    metadata: {
      machine_type: "n3-RTX-A6000x1",
      startup_script: "#!/bin/bash\necho hi\n",
    },
    gpu: { type: "RTX-A6000", count: 1 },
    ...overrides,
  }) as any;
// (with the name CoCalc recorded for the VM: addVm's default name)
const runtime = (id: number, instance_name: string | undefined = `vm-${id}`) =>
  ({
    provider: "hyperstack",
    instance_id: String(id),
    ssh_user: "ubuntu",
    metadata: { instance_name },
  }) as any;
function addVm(status: string, extra: Partial<FakeVm> = {}): number {
  const id = mockState.nextId++;
  mockState.vms.set(id, {
    id,
    name: `vm-${id}`,
    status,
    environment: { name: "cocalc-vm-canada-1" },
    flavor: { name: "n3-RTX-A6000x1" },
    image: { name: "img" },
    security_rules: [],
    // (the API reports the list, empty when nothing is attached)
    volume_attachments: [],
    ...extra,
  });
  return id;
}

beforeEach(() => {
  mockState.vms.clear();
  mockState.envs = [];
  mockState.keys = [];
  mockState.calls = [];
  mockState.created = [];
  mockState.volumes.clear();
  mockState.instantDelete = true;
  mockState.deletedWithVolume = [];
  mockState.volumeReadMissing.clear();
  mockState.detachKeepsVmAttachment = false;
  mockState.createVolumeRace = undefined;
  mockState.vmReplies = [];
  mockState.volumeReplies = [];
});

function addVolume(status = "available", extra: Partial<FakeVolume> = {}) {
  const id = mockState.nextId++;
  mockState.volumes.set(id, {
    id,
    name: `vol-${id}`,
    status,
    size: 50,
    environment: { name: "cocalc-vm-canada-1" },
    ...extra,
  });
  return id;
}

// (the caller's record of the attempt, required before any create)
const recordAttempt = { beforeCreate: async () => {} };

describe("status mapping", () => {
  it.each([
    ["ACTIVE", "1.2.3.4", "running", "ACTIVE", false],
    ["ACTIVE", "", "starting", "ACTIVE", false],
    ["CREATING", "", "starting", "CREATING", false],
    ["RESTORING", "", "starting", "RESTORING", false],
    ["HIBERNATING", "", "stopped", "STOPPING", false],
    ["DELETING", "", "stopped", "DELETING", false],
    ["HIBERNATED", "", "stopped", "HIBERNATED", true],
    ["SHUTOFF", "", "stopped", "SHUTOFF", true],
    ["ERROR", "", "error", "ERROR", false],
  ])(
    "%s (ip %p) is %s, provider_state %s, incomplete stop %p",
    (status, floating_ip, expected, providerState, incomplete) => {
      expect(hyperstackManagedStatus({ status, floating_ip } as any)).toEqual({
        status: expected,
        provider_state: providerState,
        stop_incomplete: incomplete,
      });
    },
  );

  it("marks a remaining instance (SHUTOFF, HIBERNATED) as an incomplete stop", () => {
    const shutoff = hyperstackManagedRemoteInstance({
      id: 1,
      name: "x",
      status: "SHUTOFF",
      environment: { name: "e" },
      flavor: { name: "n3-A100x1-spot" },
      security_rules: [
        {
          direction: "ingress",
          protocol: "tcp",
          port_range_min: 22,
          port_range_max: 22,
          id: 9,
        },
      ],
    } as any);
    expect(shutoff.metadata).toMatchObject({
      provider_state: "SHUTOFF",
      provider_stop_incomplete: true,
      pricing_model: "spot",
      machine_type: "n3-A100x1",
      security_rules: [
        {
          direction: "ingress",
          protocol: "tcp",
          port_range_min: 22,
          port_range_max: 22,
        },
      ],
    });
    const hibernated = hyperstackManagedRemoteInstance({
      id: 1,
      name: "x",
      status: "HIBERNATED",
      environment: { name: "e" },
      flavor: { name: "n3-A100x1" },
    } as any);
    expect(hibernated.metadata?.provider_stop_incomplete).toBe(true);
    expect(hibernated.metadata?.pricing_model).toBe("on_demand");
    const active = hyperstackManagedRemoteInstance({
      id: 1,
      name: "x",
      status: "ACTIVE",
      floating_ip: "1.2.3.4",
      environment: { name: "e" },
      flavor: { name: "n3-A100x1" },
    } as any);
    expect(active.metadata?.provider_stop_incomplete).toBeUndefined();
  });
});

describe("inertSshPublicKey", () => {
  it("is a valid OpenSSH ed25519 public key, different each time", () => {
    const key = inertSshPublicKey();
    expect(key).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ cocalc-inert$/);
    expect(inertSshPublicKey()).not.toBe(key);
    const fingerprint = execFileSync("ssh-keygen", ["-l", "-f", "-"], {
      input: `${key}\n`,
    }).toString();
    expect(fingerprint).toMatch(/^256 SHA256:\S+ cocalc-inert \(ED25519\)/);
  });
});

describe("createHost", () => {
  it("creates a stock VM with only tcp 22 and 443 and an inert key", async () => {
    setHyperstackConfig({ prefix: "project-hosts" });
    const result = await cloud.createHost(spec(), creds);
    const params = mockState.created[0];
    expect(params).toMatchObject({
      name: "cocalc-vm-0123456789abcdef01234567",
      environment_name: "cocalc-vm-canada-1",
      flavor_name: "n3-RTX-A6000x1",
      key_name: "cocalc-vm-inert-canada-1",
      image_name: "Ubuntu Server 24.04 LTS R570 CUDA 12.8",
      assign_floating_ip: true,
      user_data: "#!/bin/bash\necho hi\n",
    });
    expect(
      params.security_rules.map((r: any) => [
        r.protocol,
        r.port_range_min,
        r.port_range_max,
      ]),
    ).toEqual([
      ["tcp", 22, 22],
      ["tcp", 443, 443],
    ]);
    expect(params).not.toHaveProperty("volume_name");
    expect(result).toMatchObject({ provider: "hyperstack", zone: "CANADA-1" });
    // the project hosts' global prefix is untouched
    expect(getHyperstackConfig()).toMatchObject({
      apiKey: "test-key",
      prefix: "project-hosts",
    });
    // the inert key pair's public half is a real key
    expect(mockState.keys[0].public_key).toMatch(/^ssh-ed25519 /);
  });

  it("a CPU machine gets the plain Ubuntu image", async () => {
    await cloud.createHost(
      spec({ gpu: undefined, metadata: { machine_type: "n1-cpu-small" } }),
      creds,
    );
    expect(mockState.created[0].image_name).toBe("Ubuntu Server 24.04 LTS");
  });

  it("adopts a VM it already created instead of creating another", async () => {
    const first = await cloud.createHost(spec(), creds);
    mockState.calls = [];
    const again = await cloud.createHost(spec(), creds);
    expect(again.instance_id).toBe(first.instance_id);
    expect(mockState.calls).toEqual([]);
  });

  it.each(["ERROR", "FAILED", "DELETING"])(
    "never adopts a same-named VM in %s: deletes it, then creates a fresh one",
    async (status) => {
      const failed = addVm(status, {
        name: "cocalc-vm-0123456789abcdef01234567",
      });
      jest.useFakeTimers();
      const done = cloud.createHost(spec(), creds);
      // a VM already DELETING is waited for, not deleted again
      await jest.advanceTimersByTimeAsync(1000);
      if (status === "DELETING") mockState.vms.delete(failed);
      await jest.advanceTimersByTimeAsync(10_000);
      const created = await done;
      jest.useRealTimers();
      expect(mockState.vms.has(failed)).toBe(false);
      expect(created.instance_id).not.toBe(String(failed));
      expect(mockState.created).toHaveLength(1);
      expect(mockState.calls.includes(`delete ${failed}`)).toBe(
        status !== "DELETING",
      );
    },
  );

  it("fails (to be retried) when the failed VM is still being deleted, creating nothing", async () => {
    mockState.instantDelete = false;
    addVm("ERROR", { name: "cocalc-vm-0123456789abcdef01234567" });
    jest.useFakeTimers();
    const done = cloud.createHost(spec(), creds);
    const outcome = expect(done).rejects.toThrow("is still being deleted");
    await jest.advanceTimersByTimeAsync(
      HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS + 10_000,
    );
    await outcome;
    jest.useRealTimers();
    expect(mockState.created).toHaveLength(0);
  });

  it.each([
    ["ERROR", true],
    ["FAILED", true],
    ["DELETING", true],
    ["ACTIVE", false],
    ["SHUTOFF", false],
    ["CREATING", false],
  ])("hyperstackInstanceIsUnusable(%s) is %p", (status, unusable) => {
    expect(hyperstackInstanceIsUnusable(status)).toBe(unusable);
  });

  it("(control) a same-named VM in another environment is not adopted", async () => {
    addVm("ACTIVE", {
      name: "cocalc-vm-0123456789abcdef01234567",
      environment: { name: "cocalc-staging-vm-canada-1" },
    });
    await cloud.createHost(spec(), creds);
    expect(mockState.created).toHaveLength(1);
  });

  it("requires a flavor", async () => {
    await expect(
      cloud.createHost(spec({ metadata: {} }), creds),
    ).rejects.toThrow("needs a flavor");
    expect(mockState.created).toHaveLength(0);
  });
});

describe("start and stop", () => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ["HIBERNATED", "", ["restore", "attachPublicIP"]],
    ["SHUTOFF", "1.2.3.4", ["start"]],
    ["ACTIVE", "", ["attachPublicIP"]],
    ["ACTIVE", "1.2.3.4", []],
  ])("startHost on %s (ip %p) calls %p", async (status, ip, calls) => {
    const id = addVm(status, { floating_ip: ip });
    await cloud.startHost(runtime(id), creds);
    expect(mockState.calls).toEqual(calls.map((call) => `${call} ${id}`));
  });

  it("waits for a VM in transition, then attaches its address", async () => {
    const id = addVm("RESTORING");
    jest.useFakeTimers();
    const done = cloud.startHost(runtime(id), creds);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockState.calls).toEqual([]);
    mockState.vms.get(id)!.status = "ACTIVE";
    await jest.advanceTimersByTimeAsync(10_000);
    await done;
    expect(mockState.calls).toEqual([`attachPublicIP ${id}`]);
  });

  it("fails (to be retried) when the VM is not active in time", async () => {
    const id = addVm("RESTORING");
    jest.useFakeTimers();
    const done = cloud.startHost(runtime(id), creds);
    const outcome = expect(done).rejects.toThrow("is not active yet");
    await jest.advanceTimersByTimeAsync(
      HYPERSTACK_MANAGED_VM_START_WAIT_MS + 20_000,
    );
    await outcome;
    expect(mockState.calls).toEqual([]);
  });

  it("fails at once for a VM in ERROR, with a typed error", async () => {
    const id = addVm("ERROR");
    const err = await cloud.startHost(runtime(id), creds).catch((e) => e);
    expect(err).toBeInstanceOf(HyperstackInstanceFailedError);
    expect(err).toMatchObject({
      code: "hyperstack_instance_failed",
      instance_id: id,
      status: "ERROR",
      message: `Hyperstack VM ${id} is in ERROR`,
    });
  });

  it("startHost on a missing VM fails", async () => {
    await expect(cloud.startHost(runtime(999), creds)).rejects.toThrow(
      "is missing",
    );
  });

  it.each(["ACTIVE", "SHUTOFF", "HIBERNATED"])(
    "stopHost deletes the %s instance",
    async (status) => {
      const id = addVm(status, { floating_ip: "1.2.3.4" });
      await cloud.stopHost(runtime(id), creds);
      expect(mockState.calls).toEqual([`delete ${id}`]);
      expect(mockState.vms.has(id)).toBe(false);
    },
  );

  it("stopHost on a missing VM does nothing", async () => {
    await cloud.stopHost(runtime(999), creds);
    expect(mockState.calls).toEqual([]);
  });

  it("detaches the /home volume, waits until it is free, then deletes", async () => {
    const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
    const vol = addVolume();
    await cloud.attachVolume(
      {
        instance_id: String(id),
        instance_name: `vm-${id}`,
        volume_id: vol,
        volume_name: `vol-${vol}`,
      },
      creds,
    );
    mockState.calls = [];
    mockState.volumes.get(vol)!.reservedPolls = 2;
    jest.useFakeTimers();
    const done = cloud.stopHost(runtime(id), creds);
    await jest.advanceTimersByTimeAsync(30_000);
    await done;
    expect(mockState.calls).toEqual([`detach ${id} ${vol}`, `delete ${id}`]);
    expect(mockState.deletedWithVolume).toEqual([]);
    // the volume survives the VM
    expect(mockState.volumes.get(vol)?.status).toBe("available");
  });

  it("never deletes the instance while a volume stays attached", async () => {
    const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
    const vol = addVolume();
    await cloud.attachVolume(
      {
        instance_id: String(id),
        instance_name: `vm-${id}`,
        volume_id: vol,
        volume_name: `vol-${vol}`,
      },
      creds,
    );
    mockState.calls = [];
    mockState.volumes.get(vol)!.reservedPolls = -1; // stays reserved
    jest.useFakeTimers();
    const done = cloud.stopHost(runtime(id), creds);
    const outcome = expect(done).rejects.toThrow(
      "could not be confirmed detached; nothing was deleted",
    );
    await jest.advanceTimersByTimeAsync(
      HYPERSTACK_MANAGED_VOLUME_WAIT_MS + 10_000,
    );
    await outcome;
    expect(mockState.calls).toEqual([`detach ${id} ${vol}`]);
    expect(mockState.vms.has(id)).toBe(true);
  });
});

describe.each([
  ["stopHost", (id: number) => cloud.stopHost(runtime(id), creds)],
  ["deleteHost", (id: number) => cloud.deleteHost(runtime(id), creds)],
])(
  "%s deletes the instance only once its volumes are confirmed detached",
  (_entry, remove) => {
    afterEach(() => jest.useRealTimers());

    async function attached(count = 1) {
      const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
      const vols: number[] = [];
      for (let k = 0; k < count; k += 1) {
        const vol = addVolume();
        await cloud.attachVolume(
          {
            instance_id: String(id),
            instance_name: `vm-${id}`,
            volume_id: vol,
            volume_name: `vol-${vol}`,
          },
          creds,
        );
        vols.push(vol);
      }
      mockState.calls = [];
      return { id, vols };
    }

    /** runs the removal to its time bound; it must refuse, deleting nothing */
    async function refusesWithoutDelete(id: number, during?: () => void) {
      jest.useFakeTimers();
      const done = remove(id);
      const outcome = expect(done).rejects.toThrow(/nothing was deleted/);
      await jest.advanceTimersByTimeAsync(1);
      during?.();
      await jest.advanceTimersByTimeAsync(
        HYPERSTACK_MANAGED_VOLUME_WAIT_MS + 10_000,
      );
      await outcome;
      expect(mockState.calls).not.toContain(`delete ${id}`);
      expect(mockState.deletedWithVolume).toEqual([]);
      expect(mockState.vms.has(id)).toBe(true);
    }

    it("(a) a volume that reads as missing, from the start, is not taken as detached", async () => {
      const { id, vols } = await attached();
      mockState.volumeReadMissing.add(vols[0]);
      await refusesWithoutDelete(id);
    });

    it("(a) a volume that reads as missing while polling is not taken as detached", async () => {
      const { id, vols } = await attached();
      mockState.detachKeepsVmAttachment = true;
      mockState.volumes.get(vols[0])!.reservedPolls = 0;
      await refusesWithoutDelete(id, () =>
        mockState.volumeReadMissing.add(vols[0]),
      );
      expect(mockState.calls).toContain(`detach ${id} ${vols[0]}`);
    });

    it("(b) a volume read as available while the VM still reports it attached is not taken as detached", async () => {
      const { id, vols } = await attached();
      mockState.detachKeepsVmAttachment = true;
      mockState.volumes.get(vols[0])!.reservedPolls = 0;
      await refusesWithoutDelete(id);
      expect(mockState.calls).toContain(`detach ${id} ${vols[0]}`);
      expect(mockState.volumes.get(vols[0])!.status).toBe("available");
    });

    it("(c) an attachment without a usable volume id refuses at once: no detach, no delete", async () => {
      const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
      mockState.vms.get(id)!.volume_attachments = [
        { volume: { id: null }, status: "ATTACHED", device: "x" },
      ];
      await expect(remove(id)).rejects.toThrow(
        "reports an attachment without a usable volume id; nothing was deleted",
      );
      expect(mockState.calls).toEqual([]);
      expect(mockState.vms.has(id)).toBe(true);
    });

    it("a VM that doesn't report its attachment list at all is not taken as having none", async () => {
      const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
      delete mockState.vms.get(id)!.volume_attachments;
      await refusesWithoutDelete(id);
    });

    it("a volume newly attached while it runs refuses: no delete", async () => {
      const { id } = await attached();
      const late = addVolume("in-use");
      jest.useFakeTimers();
      const done = remove(id);
      const outcome = expect(done).rejects.toThrow(
        /were attached while it was being stopped; nothing was deleted/,
      );
      await jest.advanceTimersByTimeAsync(1);
      mockState.vms.get(id)!.volume_attachments!.push({
        volume: { id: late },
        status: "ATTACHED",
        device: "y",
      });
      await jest.advanceTimersByTimeAsync(60_000);
      await outcome;
      expect(mockState.calls).not.toContain(`delete ${id}`);
    });

    it("with two volumes, the first reappearing attached during the second detach refuses: no delete", async () => {
      const { id, vols } = await attached(2);
      // (both become available: only the reappearance can block the delete)
      mockState.volumes.get(vols[0])!.reservedPolls = 0;
      mockState.volumes.get(vols[1])!.reservedPolls = 2;
      await refusesWithoutDelete(id, () => {
        mockState.vms.get(id)!.volume_attachments!.push({
          volume: { id: vols[0] },
          status: "ATTACHED",
          device: "z",
        });
        mockState.volumes.get(vols[0])!.status = "in-use";
      });
    });

    it("the first observation is kept: a volume it showed attached, then gone from the VM's list but still in use, blocks the delete", async () => {
      const { id, vols } = await attached();
      const vm = mockState.vms.get(id)!;
      // the first read shows the volume attached; every later read, none
      const firstRead = {
        ...vm,
        volume_attachments: [...(vm.volume_attachments ?? [])],
      };
      mockState.vmReplies.push(() => firstRead);
      vm.volume_attachments = [];
      await refusesWithoutDelete(id);
      expect(mockState.volumes.get(vols[0])!.status).toBe("in-use");
    });

    it("a reply without a well-formed VM refuses: no detach, no delete", async () => {
      const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
      for (const reply of [() => ({}), () => null, () => ({ id: id + 1 })]) {
        mockState.vmReplies.push(reply);
        await expect(remove(id)).rejects.toThrow("no well-formed VM");
      }
      expect(mockState.calls).toEqual([]);
    });

    it("a 503 that says 'not found' is not 'gone': no delete", async () => {
      const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
      mockState.vmReplies.push(() => {
        throw Object.assign(new Error("upstream not found"), { status: 503 });
      });
      await expect(remove(id)).rejects.toThrow("upstream not found");
      expect(mockState.calls).toEqual([]);
    });

    it("a VM that reads as gone (404) during the confirmation is not deleted again", async () => {
      const { id } = await attached();
      jest.useFakeTimers();
      const done = remove(id);
      await jest.advanceTimersByTimeAsync(1);
      mockState.vms.delete(id);
      await jest.advanceTimersByTimeAsync(60_000);
      await done;
      expect(mockState.calls).not.toContain(`delete ${id}`);
    });

    it("a volume read that returns another volume refuses: no delete", async () => {
      const { id, vols } = await attached();
      mockState.volumes.get(vols[0])!.reservedPolls = 0;
      mockState.volumeReplies.push(() => ({
        ...mockState.volumes.get(vols[0])!,
        id: vols[0] + 63,
        status: "available",
      }));
      await expect(remove(id)).rejects.toThrow("no well-formed volume");
      expect(mockState.calls).not.toContain(`delete ${id}`);
    });

    it("a volume the VM reports DETACHED is still read by id: if it shows an attachment to the VM, no delete", async () => {
      const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
      const vol = addVolume("available");
      mockState.vms.get(id)!.volume_attachments = [
        { volume: { id: vol }, status: "DETACHED", device: "x" },
      ];
      (mockState.volumes.get(vol) as any).attachments = [
        { instance_id: id, status: "ATTACHED" },
      ];
      await refusesWithoutDelete(id);
    });

    it("a VM under a longer namespace (cocalc-hs-abcdefg-) is not under cocalc-hs-abcdef: never touched", async () => {
      const id = addVm("ACTIVE", {
        environment: { name: "cocalc-hs-abcdefg-canada-1" },
      });
      const site = { apiKey: "k", prefix: "cocalc-hs-abcdef" };
      await expect(
        _entry === "stopHost"
          ? cloud.stopHost(runtime(id), site)
          : cloud.deleteHost(runtime(id), site),
      ).rejects.toThrow("not this site's");
      expect(mockState.calls).toEqual([]);
    });

    it("a VM in this site's environment whose name isn't the one recorded for it is never touched", async () => {
      const id = addVm("ACTIVE", { name: "someone-else-vm" });
      await expect(
        _entry === "stopHost"
          ? cloud.stopHost(runtime(id), creds)
          : cloud.deleteHost(runtime(id), creds),
      ).rejects.toThrow(`not 'vm-${id}'`);
      expect(mockState.calls).toEqual([]);
    });

    it("a prefix of the recorded name is not the name: never touched", async () => {
      const id = addVm("ACTIVE", { name: "cocalc-vm-abc-x" });
      await expect(
        _entry === "stopHost"
          ? cloud.stopHost(runtime(id, "cocalc-vm-abc"), creds)
          : cloud.deleteHost(runtime(id, "cocalc-vm-abc"), creds),
      ).rejects.toThrow("nothing was done");
      expect(mockState.calls).toEqual([]);
    });

    it("no recorded name: refused, never touched", async () => {
      const id = addVm("ACTIVE");
      await expect(
        _entry === "stopHost"
          ? cloud.stopHost(runtime(id, ""), creds)
          : cloud.deleteHost(runtime(id, ""), creds),
      ).rejects.toThrow("no recorded name");
      expect(mockState.calls).toEqual([]);
    });

    it("a VM in another site's environment is never touched", async () => {
      const id = addVm("ACTIVE", {
        environment: { name: "other-site-canada-1" },
      });
      await expect(remove(id)).rejects.toThrow("not this site's");
      expect(mockState.calls).toEqual([]);
      expect(mockState.vms.has(id)).toBe(true);
    });

    it("(d) control: the detach clears the VM's attachments and the volumes become available: then the delete", async () => {
      const { id, vols } = await attached(2);
      for (const vol of vols) mockState.volumes.get(vol)!.reservedPolls = 1;
      jest.useFakeTimers();
      const done = remove(id);
      await jest.advanceTimersByTimeAsync(60_000);
      await done;
      expect(mockState.calls).toEqual([
        `detach ${id} ${vols[0]}`,
        `detach ${id} ${vols[1]}`,
        `delete ${id}`,
      ]);
      expect(mockState.deletedWithVolume).toEqual([]);
      for (const vol of vols)
        expect(mockState.volumes.get(vol)?.status).toBe("available");
    });
  },
);

describe("volumes", () => {
  afterEach(() => jest.useRealTimers());

  it("creates a volume in the managed environment, once", async () => {
    const created = await cloud.createVolume(
      { name: "cocalc-vol-abc", size_gb: 50, region: "CANADA-1" },
      creds,
      recordAttempt,
    );
    expect(created).toMatchObject({
      name: "cocalc-vol-abc",
      size: 50,
      environment: { name: "cocalc-vm-canada-1" },
    });
    const again = await cloud.createVolume(
      { name: "cocalc-vol-abc", size_gb: 50, region: "CANADA-1" },
      creds,
      recordAttempt,
    );
    expect(again.id).toBe(created.id);
    expect(
      mockState.calls.filter((c) => c.startsWith("createVolume")),
    ).toHaveLength(1);
  });

  it.each([
    ["another environment", { environment: { name: "other-deployment" } }],
    ["another size", { size: 10 }],
    ["one attached to an instance", { status: "in-use" }],
  ])(
    "never adopts a same-named volume from %s: refuses, creating nothing",
    async (_label, extra) => {
      const existing = addVolume("available", {
        name: "cocalc-vol-abc",
        size: 50,
        environment: { name: "cocalc-vm-canada-1" },
        ...extra,
      });
      await expect(
        cloud.createVolume(
          { name: "cocalc-vol-abc", size_gb: 50, region: "CANADA-1" },
          creds,
          recordAttempt,
        ),
      ).rejects.toThrow("it was not adopted, and no volume was created");
      expect(
        mockState.calls.filter((c) => c.startsWith("createVolume")),
      ).toEqual([]);
      expect(mockState.volumes.get(existing)?.name).toBe("cocalc-vol-abc");
    },
  );

  it.each([
    ["this deployment's, of the size asked: adopted", {}, true],
    [
      "another deployment's: refused",
      { environment: { name: "other" } },
      false,
    ],
    ["of another size: refused", { size: 10 }, false],
  ])(
    "a create that finds its name taken by a racing create, %s",
    async (_label, extra, adopted) => {
      const raced: FakeVolume = {
        id: mockState.nextId++,
        name: "cocalc-vol-race",
        status: "available",
        size: 50,
        environment: { name: "cocalc-vm-canada-1" },
        ...extra,
      };
      mockState.createVolumeRace = raced;
      const create = cloud.createVolume(
        { name: "cocalc-vol-race", size_gb: 50, region: "CANADA-1" },
        creds,
        recordAttempt,
      );
      if (adopted) {
        expect((await create).id).toBe(raced.id);
      } else {
        await expect(create).rejects.toThrow("it was not adopted");
      }
    },
  );

  it("delete needs a positively free volume: available but still listing an attachment is not deleted", async () => {
    const vol = addVolume("available");
    (mockState.volumes.get(vol) as any).attachments = [
      { instance_id: 5, status: "ATTACHED" },
    ];
    jest.useFakeTimers();
    const done = cloud.deleteVolume(vol, creds, { name: `vol-${vol}` });
    const outcome = expect(done).rejects.toThrow("not free to delete");
    await jest.advanceTimersByTimeAsync(
      HYPERSTACK_MANAGED_VOLUME_WAIT_MS + 10_000,
    );
    await outcome;
    expect(mockState.calls).not.toContain(`deleteVolume ${vol}`);
  });

  it("delete is done only when a read by id says the volume is gone", async () => {
    const vol = addVolume("available");
    jest.useFakeTimers();
    const done = cloud.deleteVolume(vol, creds, { name: `vol-${vol}` });
    await jest.advanceTimersByTimeAsync(10_000);
    await done;
    expect(mockState.calls).toContain(`deleteVolume ${vol}`);
    expect(mockState.volumes.has(vol)).toBe(false);
  });

  it("attach returns the by-id device path, and is idempotent", async () => {
    const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
    const vol = addVolume();
    const first = await cloud.attachVolume(
      {
        instance_id: String(id),
        instance_name: `vm-${id}`,
        volume_id: vol,
        volume_name: `vol-${vol}`,
      },
      creds,
    );
    expect(first.device).toBe(`/dev/disk/by-id/virtio-${vol}-serial`);
    const again = await cloud.attachVolume(
      {
        instance_id: String(id),
        instance_name: `vm-${id}`,
        volume_id: vol,
        volume_name: `vol-${vol}`,
      },
      creds,
    );
    expect(again).toEqual(first);
    expect(mockState.calls.filter((c) => c.startsWith("attach"))).toHaveLength(
      1,
    );
  });

  it("attach waits out a reserved volume", async () => {
    const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
    const vol = addVolume("reserved", { reservedPolls: 2 });
    jest.useFakeTimers();
    const done = cloud.attachVolume(
      {
        instance_id: String(id),
        instance_name: `vm-${id}`,
        volume_id: vol,
        volume_name: `vol-${vol}`,
      },
      creds,
    );
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(done).resolves.toMatchObject({ device: expect.any(String) });
  });

  it("delete refuses an attached volume and waits out reserved", async () => {
    const attached = addVolume("in-use");
    await expect(
      cloud.deleteVolume(attached, creds, { name: `vol-${attached}` }),
    ).rejects.toThrow("is still attached");
    const reserved = addVolume("reserved", { reservedPolls: 2 });
    jest.useFakeTimers();
    const done = cloud.deleteVolume(reserved, creds, {
      name: `vol-${reserved}`,
    });
    await jest.advanceTimersByTimeAsync(30_000);
    await done;
    expect(mockState.volumes.has(reserved)).toBe(false);
    expect(mockState.volumes.has(attached)).toBe(true);
  });

  it("delete gives up (to be retried) on a volume reserved too long", async () => {
    const vol = addVolume("reserved", { reservedPolls: -1 });
    jest.useFakeTimers();
    const done = cloud.deleteVolume(vol, creds, { name: `vol-${vol}` });
    const outcome = expect(done).rejects.toThrow("is not free to delete");
    await jest.advanceTimersByTimeAsync(
      HYPERSTACK_MANAGED_VOLUME_WAIT_MS + 10_000,
    );
    await outcome;
    expect(mockState.volumes.has(vol)).toBe(true);
  });
});

describe("deleteHost and getInstance", () => {
  afterEach(() => jest.useRealTimers());

  it("deletes and returns once the VM is gone", async () => {
    const id = addVm("HIBERNATED");
    mockState.instantDelete = false;
    jest.useFakeTimers();
    const done = cloud.deleteHost(runtime(id), creds);
    await jest.advanceTimersByTimeAsync(10);
    expect(mockState.calls).toEqual([`delete ${id}`]);
    mockState.vms.delete(id);
    await jest.advanceTimersByTimeAsync(5000);
    await expect(done).resolves.toBeUndefined();
  });

  it("does not delete again while deleting, and fails after the bound", async () => {
    const id = addVm("DELETING");
    mockState.instantDelete = false;
    jest.useFakeTimers();
    const done = cloud.deleteHost(runtime(id), creds);
    const outcome = expect(done).rejects.toThrow("is still being deleted");
    await jest.advanceTimersByTimeAsync(
      HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS + 10_000,
    );
    await outcome;
    expect(mockState.calls).toEqual([]);
  });

  it("a missing VM is already deleted", async () => {
    await expect(
      cloud.deleteHost(runtime(999), creds),
    ).resolves.toBeUndefined();
    expect(mockState.calls).toEqual([]);
  });

  it("getInstance is undefined for a missing VM", async () => {
    await expect(
      cloud.getInstance(runtime(999), creds),
    ).resolves.toBeUndefined();
    const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
    await expect(cloud.getInstance(runtime(id), creds)).resolves.toMatchObject({
      instance_id: String(id),
      public_ip: "1.2.3.4",
    });
    expect(await cloud.getStatus(runtime(id), creds)).toBe("running");
  });
});

describe("selectUbuntuImage", () => {
  const images = [
    {
      type: "Ubuntu",
      region_name: "R",
      images: [
        { name: "u2204", version: "22.04" },
        { name: "u2404", version: "24.04" },
        { name: "u2404-cuda", version: "24.04 cuda" },
      ],
    },
  ] as any;
  it("prefers CUDA for GPUs, plain otherwise, and refuses old releases", () => {
    expect(selectUbuntuImage(images, "R", true)).toBe("u2404-cuda");
    expect(selectUbuntuImage(images, "R", false)).toBe("u2404");
    expect(() => selectUbuntuImage(images, "OTHER", false)).toThrow(
      "no Hyperstack Ubuntu 24.04+ images for OTHER",
    );
  });
  // seen live: the newest CUDA image in CANADA-1 runs only on B300 machines
  it("skips an image restricted to other flavors", () => {
    const restricted = [
      {
        type: "Ubuntu",
        region_name: "R",
        images: [
          { name: "u2404-cuda-12", version: "24.04 R570 CUDA 12.8" },
          {
            name: "u2404-cuda-13",
            version: "24.04 R595 CUDA 13.2",
            flavor_restrictions: {
              has_flavor_restrictions: true,
              restriction_type: "hard",
              compatible_flavors: [{ flavor_name: "n3-B300-SXM6x8" }],
            },
          },
        ],
      },
    ] as any;
    expect(selectUbuntuImage(restricted, "R", true, "n3-RTX-A6000x1")).toBe(
      "u2404-cuda-12",
    );
    expect(selectUbuntuImage(restricted, "R", true, "n3-B300-SXM6x8")).toBe(
      "u2404-cuda-13",
    );
  });
});

describe("ownership is checked on the fresh read every operation acts on", () => {
  afterEach(() => jest.useRealTimers());
  const foreign = [
    [
      "in another site's environment",
      { environment: { name: "other-site-canada-1" } },
    ],
    ["with another name than the one recorded", { name: "someone-else" }],
  ] as const;

  it.each(foreign)(
    "start: a server %s is not started, restored or given an address",
    async (_what, extra) => {
      for (const status of ["SHUTOFF", "HIBERNATED", "ACTIVE"]) {
        mockState.calls = [];
        const id = addVm(status, extra as any);
        const runtime_ = runtime(id, `vm-${id}`);
        await expect(cloud.startHost(runtime_, creds)).rejects.toThrow(
          "nothing was done",
        );
        expect(mockState.calls).toEqual([]);
      }
    },
  );

  it("start: a server that is no longer this VM by the time it is active gets no address", async () => {
    const id = addVm("SHUTOFF");
    // (the second read, after the start, reports another server's name)
    mockState.vmReplies = [
      (vmId) => mockState.vms.get(vmId),
      (vmId) => ({
        ...mockState.vms.get(vmId),
        status: "ACTIVE",
        name: "someone-else",
      }),
    ];
    await expect(cloud.startHost(runtime(id), creds)).rejects.toThrow(
      "not 'vm-",
    );
    expect(mockState.calls).toEqual([`start ${id}`]);
  });

  it("(control) start of this site's server goes ahead", async () => {
    const id = addVm("SHUTOFF");
    await cloud.startHost(runtime(id), creds);
    expect(mockState.calls).toContain(`start ${id}`);
  });

  it.each(foreign)(
    "attach: to a server %s, refused, nothing attached",
    async (_what, extra) => {
      const id = addVm("ACTIVE", extra as any);
      const vol = addVolume();
      await expect(
        cloud.attachVolume(
          {
            instance_id: String(id),
            instance_name: `vm-${id}`,
            volume_id: vol,
            volume_name: `vol-${vol}`,
          },
          creds,
        ),
      ).rejects.toThrow("nothing was done");
      expect(mockState.calls).toEqual([]);
    },
  );

  it.each([
    [
      "in another site's environment",
      { environment: { name: "other-site-canada-1" } },
    ],
    ["with another name than the one recorded", { name: "someone-elses-vol" }],
  ])("attach: a volume %s, refused, nothing attached", async (_what, extra) => {
    const id = addVm("ACTIVE");
    const vol = addVolume("available", extra as any);
    await expect(
      cloud.attachVolume(
        {
          instance_id: String(id),
          instance_name: `vm-${id}`,
          volume_id: vol,
          volume_name: `vol-${vol}`,
        },
        creds,
      ),
    ).rejects.toThrow("nothing was done");
    expect(mockState.calls).toEqual([]);
  });

  it.each(foreign)(
    "detach: from a server %s, refused, nothing detached",
    async (_what, extra) => {
      const vol = addVolume("in-use");
      const id = addVm("ACTIVE", {
        ...(extra as any),
        volume_attachments: [{ volume: { id: vol }, status: "ATTACHED" }],
      });
      await expect(
        cloud.detachVolume(
          {
            instance_id: String(id),
            instance_name: `vm-${id}`,
            volume_id: vol,
          },
          creds,
        ),
      ).rejects.toThrow("nothing was done");
      expect(mockState.calls).toEqual([]);
    },
  );

  it.each([
    ["renamed", { name: "someone-elses-vol" }],
    ["resized", { size: 100 }],
    [
      "moved to another environment",
      { environment: { name: "other-site-canada-1" } },
    ],
  ])(
    "delete: a volume that, on a later fresh read while waiting, is %s: refused, not deleted",
    async (_what, extra) => {
      const vol = addVolume("reserved");
      mockState.volumes.get(vol)!.reservedPolls = -1;
      mockState.volumeReplies = [
        (id) => mockState.volumes.get(id),
        (id) => ({ ...mockState.volumes.get(id), ...extra }),
      ];
      jest.useFakeTimers();
      const done = cloud
        .deleteVolume(vol, creds, { name: `vol-${vol}`, size_gb: 50 })
        .catch((e) => e);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(`${await done}`).toMatch("nothing was done");
      expect(mockState.calls).toEqual([]);
    },
  );

  it.each(foreign)(
    "status and instance: a server %s under the recorded id is never reported as the VM, nor as its absence",
    async (_what, extra) => {
      const id = addVm("ACTIVE", extra as any);
      await expect(
        cloud.getStatus(runtime(id, `vm-${id}`), creds),
      ).rejects.toThrow("nothing was done");
      await expect(
        cloud.getInstance(runtime(id, `vm-${id}`), creds),
      ).rejects.toThrow("nothing was done");
    },
  );

  it("(control) status and instance of this site's server", async () => {
    const id = addVm("ACTIVE", { floating_ip: "1.2.3.4" });
    await expect(cloud.getStatus(runtime(id), creds)).resolves.toBe("running");
    await expect(cloud.getInstance(runtime(id), creds)).resolves.toMatchObject({
      instance_id: String(id),
    });
  });

  it("listInstances: only this site's environments, even for the same name", async () => {
    const ours = addVm("ACTIVE", { name: "cocalc-vm-same" });
    addVm("ACTIVE", {
      name: "cocalc-vm-same",
      environment: { name: "other-site-canada-1" },
    });
    const listed = await cloud.listInstances(creds, {
      namePrefix: "cocalc-vm-same",
    });
    expect(listed.map((i) => i.instance_id)).toEqual([String(ours)]);
  });
});

describe("attach checks identity on every read it waits through", () => {
  afterEach(() => jest.useRealTimers());
  const attach = (id: number, vol: number) =>
    cloud.attachVolume(
      {
        instance_id: String(id),
        instance_name: `vm-${id}`,
        volume_id: vol,
        volume_name: `vol-${vol}`,
      },
      creds,
    );

  it.each([
    ["renamed", { name: "someone-elses-vol" }],
    [
      "in another site's environment",
      { environment: { name: "other-site-canada-1" } },
    ],
  ])(
    "the volume, first reserved, then read %s while waiting to be free: zero attach calls",
    async (_what, extra) => {
      const id = addVm("ACTIVE");
      const vol = addVolume("reserved");
      mockState.volumeReplies = [
        (v) => mockState.volumes.get(v), // the first identity read
        (v) => mockState.volumes.get(v), // the wait's first poll: reserved
        (v) => ({ ...mockState.volumes.get(v), status: "available", ...extra }),
        (v) => ({ ...mockState.volumes.get(v), status: "in-use" }),
      ];
      jest.useFakeTimers();
      const done = attach(id, vol).catch((e) => e);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(`${await done}`).toMatch("nothing was done");
      expect(mockState.calls.filter((c) => c.startsWith("attach"))).toEqual([]);
    },
  );

  it("the VM, no longer this site's when read again right before the attach: zero attach calls", async () => {
    const id = addVm("ACTIVE");
    const vol = addVolume("available");
    mockState.vmReplies = [
      (v) => mockState.vms.get(v),
      (v) => ({ ...mockState.vms.get(v), name: "someone-else" }),
    ];
    await expect(attach(id, vol)).rejects.toThrow("nothing was done");
    expect(mockState.calls.filter((c) => c.startsWith("attach"))).toEqual([]);
  });

  it("the volume, renamed when read after the attach: the device isn't accepted", async () => {
    const id = addVm("ACTIVE");
    const vol = addVolume("available");
    mockState.volumeReplies = [
      (v) => mockState.volumes.get(v),
      (v) => mockState.volumes.get(v),
      (v) => ({
        ...mockState.volumes.get(v),
        status: "in-use",
        name: "someone-elses-vol",
      }),
    ];
    await expect(attach(id, vol)).rejects.toThrow("nothing was done");
  });

  it("(control) this site's VM and volume: attached once", async () => {
    const id = addVm("ACTIVE");
    const vol = addVolume("available");
    await attach(id, vol);
    expect(mockState.calls.filter((c) => c.startsWith("attach"))).toEqual([
      `attach ${id} ${vol}`,
    ]);
  });
});

describe("a volume is adopted only on positive evidence that it is free", () => {
  const create = () =>
    cloud.createVolume(
      { name: "cocalc-vol-adopt", size_gb: 50, region: "CANADA-1" },
      creds,
      recordAttempt,
    );
  const existing = (status: any) =>
    addVolume("available", {
      // (the status as given, absent included)
      status,
      name: "cocalc-vol-adopt",
      size: 50,
      environment: { name: "cocalc-vm-canada-1" },
    });
  const creates = () =>
    mockState.calls.filter((c) => c.startsWith("createVolume"));

  it("(control) available, attached to nothing: adopted, no create", async () => {
    const id = existing("available");
    expect((await create()).id).toBe(id);
    expect(creates()).toEqual([]);
  });

  it.each(["creating", "reserved"])(
    "%s (still settling): not adopted yet, retried; no create",
    async (status) => {
      existing(status);
      await expect(create()).rejects.toThrow("is adopted once available");
      expect(creates()).toEqual([]);
    },
  );

  it.each(["error", "deleting", undefined, "something-new"])(
    "state %s: refused; no create",
    async (status) => {
      existing(status);
      await expect(create()).rejects.toThrow("not free; it was not adopted");
      expect(creates()).toEqual([]);
    },
  );

  it("available in the list but in error on the fresh read by id: refused", async () => {
    const id = existing("available");
    mockState.volumeReplies = [
      (v) => ({ ...mockState.volumes.get(v), status: "error" }),
    ];
    await expect(create()).rejects.toThrow("not free");
    expect(creates()).toEqual([]);
    expect(mockState.volumes.has(id)).toBe(true);
  });
});
