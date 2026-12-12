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
};

const mockState = {
  vms: new Map<number, FakeVm>(),
  envs: [] as { name: string }[],
  keys: [] as { name: string; public_key: string }[],
  calls: [] as string[],
  nextId: 100,
  created: [] as any[],
};
const notFound = () => new Error("Virtual machine not_found");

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
  hibernateVirtualMachine: async (id: number) => {
    mockState.calls.push(`hibernate ${id}`);
  },
  attachPublicIP: async (id: number) => {
    mockState.calls.push(`attachPublicIP ${id}`);
  },
  deleteVirtualMachine: async (id: number) => {
    mockState.calls.push(`delete ${id}`);
    if (!mockState.vms.has(id)) throw notFound();
    mockState.vms.get(id)!.status = "DELETING";
  },
}));

import { getHyperstackConfig, setHyperstackConfig } from "../hyperstack/config";
import {
  HYPERSTACK_MANAGED_VM_DELETE_WAIT_MS,
  HYPERSTACK_MANAGED_VM_START_WAIT_MS,
  HyperstackManagedVmCloud,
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
const runtime = (id: number) =>
  ({
    provider: "hyperstack",
    instance_id: String(id),
    ssh_user: "ubuntu",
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
});

describe("status mapping", () => {
  it.each([
    ["ACTIVE", "1.2.3.4", "running", "ACTIVE", false],
    ["ACTIVE", "", "starting", "ACTIVE", false],
    ["CREATING", "", "starting", "CREATING", false],
    ["RESTORING", "", "starting", "RESTORING", false],
    ["HIBERNATING", "", "stopped", "STOPPING", false],
    ["DELETING", "", "stopped", "DELETING", false],
    ["HIBERNATED", "", "stopped", "HIBERNATED", false],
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

  it("marks only SHUTOFF as an incomplete stop on the instance", () => {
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
    expect(hibernated.metadata?.provider_stop_incomplete).toBeUndefined();
    expect(hibernated.metadata?.pricing_model).toBe("on_demand");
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

  it("fails at once for a VM in ERROR", async () => {
    const id = addVm("ERROR");
    await expect(cloud.startHost(runtime(id), creds)).rejects.toThrow(
      "is in ERROR",
    );
  });

  it("startHost on a missing VM fails", async () => {
    await expect(cloud.startHost(runtime(999), creds)).rejects.toThrow(
      "is missing",
    );
  });

  it.each(["ACTIVE", "SHUTOFF"])("stopHost hibernates %s", async (status) => {
    const id = addVm(status, { floating_ip: "1.2.3.4" });
    await cloud.stopHost(runtime(id), creds);
    expect(mockState.calls).toEqual([`hibernate ${id}`]);
  });

  it.each(["HIBERNATED", "HIBERNATING", "DELETING"])(
    "stopHost leaves %s alone",
    async (status) => {
      const id = addVm(status);
      await cloud.stopHost(runtime(id), creds);
      expect(mockState.calls).toEqual([]);
    },
  );

  it("stopHost on a missing VM does nothing", async () => {
    await cloud.stopHost(runtime(999), creds);
    expect(mockState.calls).toEqual([]);
  });
});

describe("deleteHost and getInstance", () => {
  afterEach(() => jest.useRealTimers());

  it("deletes and returns once the VM is gone", async () => {
    const id = addVm("HIBERNATED");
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
});
