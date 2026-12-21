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

// Work queued for Hyperstack while its switch is off creates nothing: a VM
// requested to run is stopped with the reason, and a volume not created yet
// is marked failed with it. With the switch on, the same work reaches the
// provider.

let mockEnabled = false;
let vmRow: any;
let volumeRow: any;
const PROVIDER_REACHED = "provider reached";
const updateComputeVm = jest.fn(async (_id: string, patch: any) => {
  vmRow = { ...vmRow, ...patch };
  return vmRow;
});
const updateComputeVolume = jest.fn(async (_id: string, patch: any) => {
  volumeRow = { ...volumeRow, ...patch };
  return volumeRow;
});
const createProviderComputeVm = jest.fn(async () => {
  throw new Error(PROVIDER_REACHED);
});
const ensureProviderComputeVolume = jest.fn(async () => {
  throw new Error(PROVIDER_REACHED);
});
let mockObserved: any = { status: "missing" };
const inspectProviderComputeVm = jest.fn(async () => mockObserved);
const startProviderComputeVm = jest.fn(async () => {
  throw new Error(PROVIDER_REACHED);
});

jest.mock("./providers/hyperstack-catalog", () => ({
  ...jest.requireActual("./providers/hyperstack-catalog"),
  getHyperstackComputeSettings: async () => ({
    apiKey: "synthetic-key",
    enabled: mockEnabled,
  }),
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: (...a: any[]) => (updateComputeVm as any)(...a),
  updateComputeVmProviderObservation: async () => undefined,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async () => undefined,
  computeInstanceGenerationEnded: async () => false,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    // (the conditional update, on the in-memory row)
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    vmRow = { ...vmRow, ...updates(vmRow) };
    return { vm: vmRow, applied: true };
  },
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
  isComputeVolumeV2: () => true,
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => volumeRow,
  updateComputeVolume: (...a: any[]) => (updateComputeVolume as any)(...a),
  appendComputeVolumeEvent: async () => undefined,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  createProviderComputeVm: (...a: any[]) =>
    (createProviderComputeVm as any)(...a),
  ensureProviderComputeVolume: (...a: any[]) =>
    (ensureProviderComputeVolume as any)(...a),
  inspectProviderComputeVm: (...a: any[]) =>
    (inspectProviderComputeVm as any)(...a),
  startProviderComputeVm: (...a: any[]) =>
    (startProviderComputeVm as any)(...a),
  setProviderComputeMachineType: async () => undefined,
  ensureProviderComputePublicAddressAttached: async () => undefined,
}));

import { handleComputeWork } from "./worker";
import { HYPERSTACK_TURNED_OFF } from "./providers/hyperstack-switch";

const vm = (overrides: any = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "gpu-box",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  provider: "hyperstack",
  region: "CANADA-1",
  machine_type: "n3-RTX-A6000x1",
  state: "stopped",
  desired_state: "running",
  desired_pricing_model: "on_demand",
  effective_pricing_model: "on_demand",
  funding_mode: "account-prepaid",
  instance_generation: 1,
  ready_at: null,
  home_volume_id: null,
  metadata: {},
  ...overrides,
});
const volume = (overrides: any = {}) => ({
  id: "33333333-3333-4333-8333-333333333333",
  name: "home",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  provider: "hyperstack",
  region: "CANADA-1",
  state: "requested",
  desired_state: "ready",
  desired_size_gb: 50,
  ready_at: null,
  metadata: {},
  ...overrides,
});
const work = (resource_kind: string, action: string, resource_id: string) =>
  handleComputeWork({
    id: "w",
    resource_kind,
    resource_id,
    action,
    idempotency_key: `${action}-1`,
  } as any);

beforeEach(() => {
  mockEnabled = false;
  for (const m of [
    updateComputeVm,
    updateComputeVolume,
    createProviderComputeVm,
    ensureProviderComputeVolume,
    startProviderComputeVm,
  ]) {
    m.mockClear();
  }
});

const stoppedInstance = {
  status: "stopped",
  instance: { instance_id: "1", status: "SHUTOFF", metadata: {} },
};
for (const [label, action, observed] of [
  ["a queued provision", "provision", { status: "missing" }],
  ["a start whose instance is gone", "start", { status: "missing" }],
  ["a start of a stopped instance", "start", stoppedInstance],
] as const) {
  it(`${label}: stopped with the reason, nothing created or started`, async () => {
    vmRow = vm();
    mockObserved = observed;
    await work("vm", action, vmRow.id).catch(() => undefined);
    expect(createProviderComputeVm).not.toHaveBeenCalled();
    expect(startProviderComputeVm).not.toHaveBeenCalled();
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      error: HYPERSTACK_TURNED_OFF,
    });
  });
}

it("(control) switch on: a start of a stopped instance reaches the provider", async () => {
  mockEnabled = true;
  vmRow = vm();
  mockObserved = stoppedInstance;
  await work("vm", "start", vmRow.id).catch(() => undefined);
  expect(startProviderComputeVm).toHaveBeenCalledTimes(1);
});

it("(control) switch on: the provision reaches the provider", async () => {
  mockEnabled = true;
  vmRow = vm();
  await expect(work("vm", "provision", vmRow.id)).rejects.toThrow(
    PROVIDER_REACHED,
  );
  expect(createProviderComputeVm).toHaveBeenCalledTimes(1);
});

it("a queued volume create: failed with the reason, nothing created", async () => {
  volumeRow = volume();
  await work("volume", "provision_volume", volumeRow.id);
  expect(ensureProviderComputeVolume).not.toHaveBeenCalled();
  expect(volumeRow).toMatchObject({
    state: "failed",
    error: HYPERSTACK_TURNED_OFF,
  });
});

it("(control) switch on: the volume create reaches the provider", async () => {
  mockEnabled = true;
  volumeRow = volume();
  await expect(
    work("volume", "provision_volume", volumeRow.id),
  ).rejects.toThrow(PROVIDER_REACHED);
  expect(ensureProviderComputeVolume).toHaveBeenCalledTimes(1);
});
