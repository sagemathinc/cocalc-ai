/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A Hyperstack instance found at start that should not be started: one left
// shut off or hibernated (e.g. from the console), or one on the old flavor
// after a machine change while stopped. It is replaced (deleted, volumes
// detached first) and a new instance provisioned, never started as is.

const PROVISION_REACHED = "provision reached";
let vmRow: any;
const updateComputeVm = jest.fn(async (_id: string, patch: any) => {
  vmRow = { ...vmRow, ...patch };
  return vmRow;
});
const insertComputeInstance = jest.fn(async () => {
  throw new Error(PROVISION_REACHED);
});
const updateComputeInstance = jest.fn(async () => undefined);
const inspectProviderComputeVm = jest.fn();
const replaceProviderComputeInstance = jest.fn(async () => undefined);
const startProviderComputeVm = jest.fn(async () => undefined);

// (every provider's switch on)
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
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
  getComputeVmById: async () => vmRow,
  updateComputeVm: (...a: any[]) => (updateComputeVm as any)(...a),
  updateComputeVmProviderObservation: async () => undefined,
  insertComputeInstance: (...a: any[]) => (insertComputeInstance as any)(...a),
  updateComputeInstance: (...a: any[]) => (updateComputeInstance as any)(...a),
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
  setComputeVmProvisionFailures: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => ({
    id: "vol",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    metadata: {},
  }),
}));
jest.mock("./funding/volume-funding", () => ({
  ...jest.requireActual("./funding/volume-funding"),
  requireCourseVolumeService: async () => undefined,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: (...a: any[]) =>
    (inspectProviderComputeVm as any)(...a),
  replaceProviderComputeInstance: (...a: any[]) =>
    (replaceProviderComputeInstance as any)(...a),
  startProviderComputeVm: (...a: any[]) =>
    (startProviderComputeVm as any)(...a),
}));

import { handleComputeWork } from "./worker";

function vm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "gpu-box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "hyperstack",
    region: "CANADA-1",
    zone: null,
    machine_type: "n3-RTX-A6000x1",
    provider_instance_id: "1211",
    cpu: 28,
    ram_gb: 58,
    gpu_type: "RTX-A6000",
    gpu_count: 1,
    boot_disk_gb: 100,
    state: "stopped",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 2,
    ready_at: new Date("2026-12-01T00:00:00Z"),
    ssh_user: "user",
    public_ip: null,
    home_volume_id: "vol",
    metadata: {},
    ...overrides,
  };
}

const observed = (machineType: string, status: string) => ({
  status: "stopped",
  instance: {
    instance_id: "1211",
    status,
    metadata: {
      machine_type: machineType,
      hyperstack_status: status,
      provider_state: status,
      provider_stop_incomplete: true,
    },
  },
});

const startWork = () =>
  handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "start",
    idempotency_key: "start-1",
  } as any);

beforeEach(() => {
  for (const m of [
    insertComputeInstance,
    updateComputeInstance,
    replaceProviderComputeInstance,
    startProviderComputeVm,
  ]) {
    m.mockClear();
  }
});

it.each([
  [
    "a shut-off instance",
    "n3-RTX-A6000x1",
    "SHUTOFF",
    "replaced_stopped_instance",
  ],
  [
    "a hibernated instance",
    "n3-RTX-A6000x1",
    "HIBERNATED",
    "replaced_stopped_instance",
  ],
  ["the old flavor", "n3-A100x1", "SHUTOFF", "replaced_machine_type"],
])(
  "replaces %s and provisions, never starts it",
  async (_label, flavor, status, reason) => {
    vmRow = vm();
    inspectProviderComputeVm.mockResolvedValue(observed(flavor, status));
    await expect(startWork()).rejects.toThrow(PROVISION_REACHED);
    expect(replaceProviderComputeInstance).toHaveBeenCalledTimes(1);
    expect(updateComputeInstance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deleted: true, terminal_reason: reason }),
    );
    expect(startProviderComputeVm).not.toHaveBeenCalled();
  },
);
