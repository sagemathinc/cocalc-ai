/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped Nebius VM whose machine or Spot cap changed is replaced, never
// started as is (#684): billing and the provider must agree.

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
const setProviderComputeMachineType = jest.fn(async () => undefined);
const spotPolicyCap = jest.fn(async () => "2.400");
const appendComputeEvent = jest.fn(async () => undefined);
const enqueueComputeWork = jest.fn(async () => undefined);
const nebiusComputeSpotPriceStopCap = jest.fn();
const stopProviderComputeVm = jest.fn(async () => undefined);
let mockProbeResult = true;
let mockDuringProbe: (() => void) | undefined;
const probeProviderComputeSpot = jest.fn(async () => {
  mockDuringProbe?.();
  return mockProbeResult;
});
const setProviderComputePricing = jest.fn(async () => undefined);

// the stop's intent check reads the VM as the lock would (here: the mocked db)
// (every provider's switch on; a test may turn one off)
const mockSettings: Record<string, unknown> = {
  compute_vm_gcp_enabled: true,
  project_hosts_nebius_enabled: true,
  compute_vm_hyperstack_enabled: true,
  compute_vm_runpod_enabled: true,
};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ ...mockSettings }),
}));
// (Nebius Spot isn't offered yet; a test may offer it, to reach the
//  replacement of a preempted Spot instance)
let mockNebiusSpotOffered = false;
jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (provider: string) => {
      const capabilities =
        actual.getManagedComputeProviderCapabilities(provider);
      return provider === "nebius" && mockNebiusSpotOffered
        ? { ...capabilities, supportsSpot: true }
        : capabilities;
    },
  };
});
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
  getComputeVmById: async () => vmRow,
  updateComputeVm: (...a: any[]) => (updateComputeVm as any)(...a),
  updateComputeVmProviderObservation: async () => undefined,
  setComputeVmProvisionFailures: async () => undefined,
  insertComputeInstance: (...a: any[]) => (insertComputeInstance as any)(...a),
  updateComputeInstance: (...a: any[]) => (updateComputeInstance as any)(...a),
  appendComputeEvent: (...a: any[]) => (appendComputeEvent as any)(...a),
  enqueueComputeWork: (...a: any[]) => (enqueueComputeWork as any)(...a),
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => {
  const actual = jest.requireActual("./provider");
  return {
    ...actual,
    inspectProviderComputeVm: (...a: any[]) =>
      (inspectProviderComputeVm as any)(...a),
    replaceProviderComputeInstance: (...a: any[]) =>
      (replaceProviderComputeInstance as any)(...a),
    startProviderComputeVm: (...a: any[]) =>
      (startProviderComputeVm as any)(...a),
    setProviderComputeMachineType: (...a: any[]) =>
      (setProviderComputeMachineType as any)(...a),
    nebiusComputeSpotPriceStopCap: (...a: any[]) =>
      (nebiusComputeSpotPriceStopCap as any)(...a),
    stopProviderComputeVm: (...a: any[]) =>
      (stopProviderComputeVm as any)(...a),
    probeProviderComputeSpot: (...a: any[]) =>
      (probeProviderComputeSpot as any)(...a),
    setProviderComputePricing: (...a: any[]) =>
      (setProviderComputePricing as any)(...a),
    // the real decision, with the observed policy cap from a fake Nebius
    nebiusComputeInstanceReplacementReason: async (vm: any, instance: any) =>
      actual.nebiusInstanceReplacementReason(vm, {
        machine_type: instance?.metadata?.machine_type,
        platform: instance?.metadata?.platform,
        spot_cap: instance?.metadata?.spot_pricing_policy_id
          ? await spotPolicyCap()
          : undefined,
      }),
  };
});

import {
  handleComputeWork,
  repairLostSshAccess,
  switchToOnDemand,
} from "./worker";
import { specFor } from "./provider";

function nebiusVm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "gpu-box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    machine_type: "1gpu-32vcpu-400gb",
    provider_spec: { platform: "gpu-h100-sxm" },
    provider_instance_id: "computeinstance-abc",
    cpu: 32,
    ram_gb: 400,
    gpu_type: "h100",
    gpu_count: 1,
    boot_disk_gb: 100,
    boot_disk_id: "cocalc-vm-x-boot",
    state: "stopped",
    desired_state: "running",
    desired_pricing_model: "spot",
    effective_pricing_model: "spot",
    instance_generation: 2,
    ready_at: new Date("2026-11-01T00:00:00Z"),
    ssh_user: "user",
    public_ip: null,
    public_address_id: "alloc-1",
    metadata: {
      billing: {
        nebius_spot: { max_price_per_gpu_hour: "2.640" },
      },
    },
    ...overrides,
  };
}

function observedStopped(machineType: string) {
  return {
    status: "stopped",
    instance: {
      instance_id: "computeinstance-abc",
      status: "STOPPED",
      metadata: {
        machine_type: machineType,
        platform: "gpu-h100-sxm",
        pricing_model: "spot",
        spot_pricing_policy_id: "policy-old",
        provider_state: "STOPPED",
      },
    },
  };
}

const startWork = (vm: any) =>
  handleComputeWork({
    id: "work-1",
    resource_kind: "vm",
    resource_id: vm.id,
    action: "start",
    idempotency_key: "start-1",
  } as any);

describe("Nebius stale-instance replacement at start (#684)", () => {
  beforeEach(() => {
    for (const m of [
      updateComputeVm,
      insertComputeInstance,
      updateComputeInstance,
      inspectProviderComputeVm,
      replaceProviderComputeInstance,
      startProviderComputeVm,
      setProviderComputeMachineType,
    ])
      m.mockClear();
  });

  it("replaces an instance on the old machine and cap, and provisions the new one", async () => {
    // a machine change (and its new cap) while stopped: the instance is still
    // the old preset under the old cap's policy
    vmRow = nebiusVm({
      machine_type: "1gpu-16vcpu-200gb",
      cpu: 16,
      ram_gb: 200,
    });
    inspectProviderComputeVm.mockResolvedValue(
      observedStopped("1gpu-32vcpu-400gb"),
    );
    await expect(startWork(vmRow)).rejects.toThrow(PROVISION_REACHED);
    expect(replaceProviderComputeInstance).toHaveBeenCalledTimes(1);
    expect(updateComputeInstance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        deleted: true,
        terminal_reason: "replaced_machine_type",
      }),
    );
    expect(startProviderComputeVm).not.toHaveBeenCalled();
    expect(setProviderComputeMachineType).not.toHaveBeenCalled();
    // the replacement is created from the VM: the new preset and billed cap
    const spec = specFor(vmRow, {} as any, undefined, "spot");
    expect(spec.metadata?.machine_type).toBe("1gpu-16vcpu-200gb");
    expect(spec.metadata?.spot_max_price_per_gpu_hour).toBe("2.640");
  });

  it("replaces an instance whose policy cap is not the billed cap", async () => {
    vmRow = nebiusVm();
    inspectProviderComputeVm.mockResolvedValue(
      observedStopped("1gpu-32vcpu-400gb"),
    );
    await expect(startWork(vmRow)).rejects.toThrow(PROVISION_REACHED);
    expect(replaceProviderComputeInstance).toHaveBeenCalledTimes(1);
    expect(updateComputeInstance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ terminal_reason: "replaced_spot_cap" }),
    );
    expect(startProviderComputeVm).not.toHaveBeenCalled();
  });

  it("starts a matching instance in place", async () => {
    vmRow = nebiusVm({
      metadata: {
        billing: { nebius_spot: { max_price_per_gpu_hour: "2.400" } },
      },
    });
    inspectProviderComputeVm.mockResolvedValue(
      observedStopped("1gpu-32vcpu-400gb"),
    );
    await startWork(vmRow).catch(() => undefined);
    expect(replaceProviderComputeInstance).not.toHaveBeenCalled();
    expect(insertComputeInstance).not.toHaveBeenCalled();
  });
});

describe("nebiusInstanceReplacementReason", () => {
  const { nebiusInstanceReplacementReason } = jest.requireActual("./provider");
  const vm = nebiusVm();
  it("matches only an instance with the VM's preset, platform and billed cap", () => {
    expect(
      nebiusInstanceReplacementReason(vm, {
        machine_type: "1gpu-32vcpu-400gb",
        platform: "gpu-h100-sxm",
        spot_cap: "2.640",
      }),
    ).toBeUndefined();
    expect(
      nebiusInstanceReplacementReason(vm, {
        machine_type: "1gpu-32vcpu-400gb",
        platform: "gpu-l40s",
        spot_cap: "2.640",
      }),
    ).toBe("platform");
    // a Spot VM without a billed cap, or an instance without a policy, fails closed
    expect(
      nebiusInstanceReplacementReason(
        { ...vm, metadata: {} },
        { machine_type: "1gpu-32vcpu-400gb", spot_cap: "2.640" },
      ),
    ).toBe("spot_cap");
    expect(
      nebiusInstanceReplacementReason(vm, {
        machine_type: "1gpu-32vcpu-400gb",
      }),
    ).toBe("spot_cap");
    // Standard and other clouds compare the machine only
    expect(
      nebiusInstanceReplacementReason(
        { ...vm, effective_pricing_model: "on_demand" },
        { machine_type: "1gpu-32vcpu-400gb" },
      ),
    ).toBeUndefined();
    expect(
      nebiusInstanceReplacementReason(
        { ...vm, provider: "gcp" },
        { machine_type: "x" },
      ),
    ).toBeUndefined();
  });
});

const work = (vm: any, action: string, key: string) =>
  handleComputeWork({
    id: "work-2",
    resource_kind: "vm",
    resource_id: vm.id,
    action,
    idempotency_key: key,
  } as any);

function preempted() {
  return {
    status: "stopped",
    instance: {
      instance_id: "computeinstance-abc",
      status: "STOPPED",
      metadata: {
        machine_type: "1gpu-32vcpu-400gb",
        platform: "gpu-h100-sxm",
        pricing_model: "spot",
        spot_pricing_policy_id: "policy-old",
        provider_state: "STOPPED",
      },
    },
  };
}

describe("reconcile of a Nebius Spot VM that Nebius stopped (#684)", () => {
  beforeEach(() => {
    for (const m of [
      updateComputeVm,
      appendComputeEvent,
      enqueueComputeWork,
      nebiusComputeSpotPriceStopCap,
      inspectProviderComputeVm,
    ])
      m.mockReset();
    updateComputeVm.mockImplementation(async (_id: string, patch: any) => {
      vmRow = { ...vmRow, ...patch };
      return vmRow;
    });
    inspectProviderComputeVm.mockResolvedValue(preempted());
  });

  const actions = (mock: jest.Mock) =>
    mock.mock.calls.map((call: any[]) => call[0]?.action);

  it("a blocked policy is a price stop: stop for the user, never a restart", async () => {
    vmRow = nebiusVm({ state: "ready" });
    nebiusComputeSpotPriceStopCap.mockResolvedValue("2.640");
    await work(vmRow, "reconcile", "reconcile-1");
    expect(actions(appendComputeEvent)).toEqual(["spot_price_stop"]);
    expect(actions(enqueueComputeWork)).toEqual(["stop"]);
    expect(
      (enqueueComputeWork.mock.calls[0] as any)[0].idempotency_key,
    ).toMatch(/^spot-price-stop:/);
    expect(vmRow.desired_state).toBe("stopped");
    expect(vmRow.error).toContain("$2.640 per GPU-hour");
  });

  it("(control) an unblocked policy is a capacity preemption, recovered as before", async () => {
    vmRow = nebiusVm({ state: "ready" });
    nebiusComputeSpotPriceStopCap.mockResolvedValue(undefined);
    await work(vmRow, "reconcile", "reconcile-2");
    expect(actions(appendComputeEvent)).toEqual(["spot_interrupted"]);
    expect(actions(enqueueComputeWork)).not.toContain("stop");
    expect(vmRow.desired_state).toBe("running");
  });

  it("a failed price-stop check falls through to the (gated) spot recovery", async () => {
    vmRow = nebiusVm({ state: "ready" });
    nebiusComputeSpotPriceStopCap.mockRejectedValue(
      new Error("billing.v1 unavailable"),
    );
    await work(vmRow, "reconcile", "reconcile-3");
    // recorded as preempted and recovered, never left "ready" and billed
    expect(actions(appendComputeEvent)).toEqual(["spot_interrupted"]);
    expect(vmRow.state).toBe("recovering");
    expect(actions(enqueueComputeWork)).not.toContain("stop");
  });
});

describe("replacing a preempted Nebius Spot instance on a provider switched off", () => {
  const recovering = () =>
    nebiusVm({
      state: "recovering",
      spot_recovery_state: {
        phase: "retrying_spot",
        last_preempted_at: "2026-11-06T00:00:00.000Z",
      },
    });
  beforeEach(() => {
    for (const m of [
      updateComputeVm,
      replaceProviderComputeInstance,
      inspectProviderComputeVm,
      nebiusComputeSpotPriceStopCap,
    ])
      m.mockReset();
    updateComputeVm.mockImplementation(async (_id: string, patch: any) => {
      vmRow = { ...vmRow, ...patch };
      return vmRow;
    });
    replaceProviderComputeInstance.mockRejectedValue(
      new Error("replace reached"),
    );
    inspectProviderComputeVm.mockResolvedValue(preempted());
    nebiusComputeSpotPriceStopCap.mockResolvedValue(undefined);
    mockNebiusSpotOffered = true;
  });
  afterEach(() => {
    mockNebiusSpotOffered = false;
    replaceProviderComputeInstance.mockReset();
    replaceProviderComputeInstance.mockResolvedValue(undefined);
  });

  it("no replacement: the VM is stopped with the reason", async () => {
    vmRow = recovering();
    mockSettings.project_hosts_nebius_enabled = false;
    try {
      await work(vmRow, "reconcile", "reconcile-off");
    } finally {
      mockSettings.project_hosts_nebius_enabled = true;
    }
    expect(replaceProviderComputeInstance).not.toHaveBeenCalled();
    expect(vmRow.desired_state).toBe("stopped");
    expect(vmRow.error).toMatch(/is turned off on this site/);
  });

  it("(control) switched on: the instance is replaced", async () => {
    vmRow = recovering();
    await expect(work(vmRow, "reconcile", "reconcile-on")).rejects.toThrow(
      "replace reached",
    );
    expect(replaceProviderComputeInstance).toHaveBeenCalledTimes(1);
  });
});

describe("the stop after a price stop keeps its explanation (#684)", () => {
  beforeEach(() => {
    updateComputeVm.mockReset();
    updateComputeVm.mockImplementation(async (_id: string, patch: any) => {
      vmRow = { ...vmRow, ...patch };
      return vmRow;
    });
    stopProviderComputeVm.mockReset();
    stopProviderComputeVm.mockRejectedValue(new Error("provider stop reached"));
  });
  const message = "Nebius stopped this Spot VM because its spot price rose";

  it("keeps vm.error for spot-price-stop work", async () => {
    vmRow = nebiusVm({
      state: "stopping",
      desired_state: "stopped",
      error: message,
    });
    await expect(
      work(vmRow, "stop", "spot-price-stop:vm:2:2026-11-06T00:00:00.000Z"),
    ).rejects.toThrow("provider stop reached");
    expect(updateComputeVm.mock.calls[0][1]).toEqual(
      expect.objectContaining({ state: "stopping", error: message }),
    );
  });

  it("(control) clears it for any other stop", async () => {
    vmRow = nebiusVm({
      state: "ready",
      desired_state: "stopped",
      error: message,
    });
    await expect(work(vmRow, "stop", "user-stop:1")).rejects.toThrow(
      "provider stop reached",
    );
    expect(updateComputeVm.mock.calls[0][1]).toEqual(
      expect.objectContaining({ state: "stopping", error: null }),
    );
  });
});

describe("the lost-SSH repair (replace the instance, provision again)", () => {
  const lostSsh = new Error("user@host: Permission denied (publickey).");
  const running = (provider: string) => ({
    ...nebiusVm(),
    provider,
    state: "starting",
    desired_state: "running",
    ready_at: new Date(),
    metadata: { provider_generation_provisioning: false },
  });
  beforeEach(() => {
    replaceProviderComputeInstance.mockClear();
    insertComputeInstance.mockClear();
    updateComputeVm.mockClear();
  });

  it.each([
    ["nebius", "project_hosts_nebius_enabled"],
    ["hyperstack", "compute_vm_hyperstack_enabled"],
  ])(
    "%s switched off: the running instance is kept (no replacement, no provision); the readiness failure is shown",
    async (provider, key) => {
      vmRow = running(provider);
      mockSettings[key] = false;
      try {
        await repairLostSshAccess(vmRow, lostSsh);
      } finally {
        mockSettings[key] = true;
      }
      expect(replaceProviderComputeInstance).not.toHaveBeenCalled();
      expect(insertComputeInstance).not.toHaveBeenCalled();
      expect(vmRow).toMatchObject({
        state: "starting",
        desired_state: "running",
        error: expect.stringMatching(
          /Permission denied \(publickey\).*the instance is kept/,
        ),
      });
    },
  );

  it.each(["nebius", "hyperstack"])(
    "(control) %s switched on: the repair replaces the instance and provisions",
    async (provider) => {
      vmRow = running(provider);
      await expect(repairLostSshAccess(vmRow, lostSsh)).rejects.toThrow(
        PROVISION_REACHED,
      );
      expect(replaceProviderComputeInstance).toHaveBeenCalledTimes(1);
    },
  );
});

describe("returning a Standard fallback to Spot (the probe creates an instance)", () => {
  // a GCP Spot VM running on its authorized Standard fallback, its hold over
  const fallback = () => ({
    ...nebiusVm(),
    provider: "gcp",
    region: "us-west1",
    zone: "us-west1-a",
    machine_type: "n1-standard-4",
    state: "ready",
    desired_state: "running",
    desired_pricing_model: "spot",
    effective_pricing_model: "on_demand",
    allow_on_demand_fallback: true,
    spot_recovery_state: {
      phase: "running_standard_fallback",
      standard_hold_until: new Date(Date.now() - 60_000).toISOString(),
    },
    metadata: {},
  });
  const probeWork = () =>
    handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action: "probe_spot",
      idempotency_key: "probe-spot:x",
    } as any);
  beforeEach(() => {
    probeProviderComputeSpot.mockClear();
    setProviderComputePricing.mockClear();
    updateComputeVm.mockClear();
    enqueueComputeWork.mockClear();
    stopProviderComputeVm.mockClear();
    mockProbeResult = true;
    mockDuringProbe = undefined;
  });

  it("switched off, work queued before: no probe, no reprice, the running fallback is kept", async () => {
    vmRow = fallback();
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await probeWork();
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(probeProviderComputeSpot).not.toHaveBeenCalled();
    expect(setProviderComputePricing).not.toHaveBeenCalled();
    expect(updateComputeVm).not.toHaveBeenCalled();
    expect(vmRow).toMatchObject({
      state: "ready",
      effective_pricing_model: "on_demand",
    });
  });

  it("switched off DURING the probe: no reprice, no stop of the running fallback", async () => {
    vmRow = fallback();
    mockDuringProbe = () => (mockSettings.compute_vm_gcp_enabled = false);
    try {
      await probeWork();
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(probeProviderComputeSpot).toHaveBeenCalledTimes(1);
    expect(setProviderComputePricing).not.toHaveBeenCalled();
    expect(updateComputeVm).not.toHaveBeenCalled();
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(vmRow.state).toBe("ready");
  });

  it("(control) switched on: the probe runs and the VM returns to Spot", async () => {
    vmRow = fallback();
    await probeWork().catch(() => undefined);
    expect(probeProviderComputeSpot).toHaveBeenCalledTimes(1);
    expect(setProviderComputePricing).toHaveBeenCalledWith(
      expect.anything(),
      "spot",
    );
  });

  it("switched off: a reconcile of the running fallback queues no probe", async () => {
    vmRow = fallback();
    inspectProviderComputeVm.mockResolvedValue({
      status: "running",
      instance: { instance_id: "i-1", public_ip: vmRow.public_ip },
    });
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await handleComputeWork({
        id: "w",
        resource_kind: "vm",
        resource_id: vmRow.id,
        action: "reconcile",
        idempotency_key: "reconcile:x",
      } as any).catch(() => undefined);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(
      enqueueComputeWork.mock.calls.filter(
        (c: any) => c[0]?.action === "probe_spot",
      ),
    ).toEqual([]);
    expect(probeProviderComputeSpot).not.toHaveBeenCalled();
  });

  it("(control) switched on: the same reconcile queues the probe", async () => {
    vmRow = fallback();
    inspectProviderComputeVm.mockResolvedValue({
      status: "running",
      instance: { instance_id: "i-1", public_ip: vmRow.public_ip },
    });
    await handleComputeWork({
      id: "w",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action: "reconcile",
      idempotency_key: "reconcile:y",
    } as any).catch(() => undefined);
    expect(
      enqueueComputeWork.mock.calls.filter(
        (c: any) => c[0]?.action === "probe_spot",
      ),
    ).toHaveLength(1);
  });
});

describe("the automatic Standard fallback on a provider switched off", () => {
  it("doesn't reprice or start: the VM is stopped with the reason", async () => {
    vmRow = {
      ...nebiusVm(),
      provider: "gcp",
      region: "us-west1",
      zone: "us-west1-a",
      state: "starting",
      desired_state: "running",
      desired_pricing_model: "spot",
      effective_pricing_model: "spot",
      allow_on_demand_fallback: true,
      metadata: {},
    };
    setProviderComputePricing.mockClear();
    startProviderComputeVm.mockClear();
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await switchToOnDemand(vmRow).catch(() => undefined);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(setProviderComputePricing).not.toHaveBeenCalled();
    expect(startProviderComputeVm).not.toHaveBeenCalled();
    expect(vmRow).toMatchObject({
      desired_state: "stopped",
      error: expect.stringMatching(/is turned off on this site/),
    });
  });
});
