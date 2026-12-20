/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A VM that cannot be provisioned stops after PROVISION_FAILURE_LIMIT spaced,
// non-retryable failures, with the error shown, instead of being retried at
// reconcile pace forever. For every provider.

let mockCapabilities: Record<string, unknown> = {};
let vmRow: any;
const events: any[] = [];
const instanceUpdates: any[] = [];
let createError: Error | undefined;
const warnings: any[] = [];
const providerCalls: string[] = [];
let inspectStatus = "missing";
let inspectSequence: string[] = [];
const inspections: string[] = [];
let startError: Error | undefined;
// hooks a test uses to turn a switch off at an exact point of a start
let onInspect: (() => void) | undefined;
let onVmUpdate: ((patch: any) => void) | undefined;
let inspectPricing: string | undefined;
// the readiness check over SSH: denied (as after a lost authorization)
let sshDenied: (() => void) | undefined;

jest.mock("@cocalc/backend/logger", () => {
  const actual = jest.requireActual("@cocalc/backend/logger");
  return {
    ...actual,
    __esModule: true,
    default: (name: string) => {
      const logger = actual.default(name);
      return {
        ...logger,
        warn: (...a: any[]) => {
          warnings.push(a);
        },
      };
    },
  };
});
jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...mockCapabilities,
    }),
  };
});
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
let mockGenerationEnded = false;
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
    onVmUpdate?.(patch);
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
  updateComputeVmProviderObservation: async () => vmRow,
  insertComputeInstance: async () => undefined,
  updateComputeInstance: async (_vm: any, patch: any) => {
    instanceUpdates.push(patch);
  },
  appendComputeEvent: async (event: any) => {
    events.push(event);
  },
  enqueueComputeWork: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
  isComputeVolumeV2: () => true,
}));
// course funding: what is reserved or ended (the rest as is)
let volumeRow: any;
const volumeUpdates: any[] = [];
const mockReserveCourseVmLaunch = jest.fn(async (vm: any) => vm);
const mockReserveCourseVolume = jest.fn(async (volume: any) => volume);
const mockEndCourseVolumeService = jest.fn(async () => undefined);
jest.mock("./funding/vm-funding", () => ({
  ...jest.requireActual("./funding/vm-funding"),
  reserveCourseVmLaunch: (vm: any) => mockReserveCourseVmLaunch(vm),
}));
jest.mock("./funding/volume-funding", () => ({
  ...jest.requireActual("./funding/volume-funding"),
  reserveCourseVolume: (volume: any) => mockReserveCourseVolume(volume),
  endCourseVolumeService: (volume: any) => mockEndCourseVolumeService(volume),
}));
jest.mock("./volume-db", () => ({
  ...jest.requireActual("./volume-db"),
  getComputeVolumeById: async () => volumeRow,
  updateComputeVolume: async (_id: string, patch: any) => {
    volumeUpdates.push(patch);
    volumeRow = { ...volumeRow, ...patch };
    return volumeRow;
  },
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  ensureUnproxiedAddressDns: async () => ({ record_id: "dns-1" }),
  deleteHostDns: async () => undefined,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  // (the provider has no server of the VM left: the stop completes)
  providerComputeInstancesLeft: async () => [],
  inspectProviderComputeVm: async () => {
    // (a test may give a sequence of observations; then the constant)
    const status = inspectSequence.length
      ? inspectSequence.shift()!
      : inspectStatus;
    inspections.push(status);
    onInspect?.();
    return {
      status,
      instance:
        status === "missing"
          ? undefined
          : {
              instance_id: "i-1",
              metadata: inspectPricing ? { pricing_model: inspectPricing } : {},
              ...(status === "running" ? { public_ip: "1.2.3.4" } : {}),
            },
    };
  },
  // (the gated mutations refuse as the provider layer's backstop does)
  startProviderComputeVm: async (vm: any) => {
    await jest
      .requireActual("./provider")
      .assertProviderSwitchedOn(vm.provider);
    providerCalls.push("start");
    if (startError) throw startError;
  },
  setProviderComputeMachineType: async (vm: any) => {
    await jest
      .requireActual("./provider")
      .assertProviderSwitchedOn(vm.provider);
    providerCalls.push("set machine type");
  },
  ensureProviderComputePublicAddressAttached: async () => undefined,
  ensureProviderComputePublicAddress: async () => ({
    id: "addr-1",
    address: "1.2.3.4",
  }),
  createProviderComputeVm: async () => {
    providerCalls.push("create");
    if (createError) throw createError;
    return { instance_id: "i-1", public_ip: "1.2.3.4" };
  },
  stopProviderComputeVm: async () => {
    providerCalls.push("stop");
  },
  detachNebiusComputeVmForIntentionalStop: async () => {
    providerCalls.push("delete instance");
  },
  releaseProviderComputePublicAddress: async () => undefined,
}));
jest.mock("./vm-ssh-identity", () => {
  const actual = jest.requireActual("./vm-ssh-identity");
  return {
    ...actual,
    withComputeVmControllerIdentity: async (_vm: any, _fn: any) => {
      if (sshDenied) {
        sshDenied();
        throw new Error("user@1.2.3.4: Permission denied (publickey).");
      }
      // (no real SSH in this harness: a readiness check fails at once,
      //  never waiting on a connection to a test address)
      throw new Error("SSH is not reachable in this test harness");
    },
  };
});
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
  updateComputeVmProjectAccessState: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async () => undefined,
}));

import {
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
  PROVISION_FAILURE_SPACING_MS,
  provisionFailureDecision,
  readyVmMetadata,
} from "./worker";
import { ComputeCapacityError } from "./providers/types";
import { ProviderTurnedOffError } from "./provider";

function vm(provider: string) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider,
    region: "us-west1",
    zone: provider === "gcp" ? "us-west1-a" : null,
    machine_type: "m",
    provider_instance_id: "i-1",
    state: "failed",
    desired_state: "running",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    home_volume_id: null,
    funding_mode: "account-prepaid",
    metadata: {
      billing: {
        stopped_rate: {
          hourly_cost_usd: "0.010000",
          pricing_snapshot: { version: 1, components: [] },
        },
      },
    },
  };
}

const T0 = Date.parse("2026-12-12T00:00:00Z");
const startWork = (at: number) => {
  jest.setSystemTime(at);
  return handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action: "start",
    idempotency_key: `start-${at}`,
  } as any);
};
const spaced = (i: number) => T0 + i * PROVISION_FAILURE_SPACING_MS;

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
  mockCapabilities = {};
  events.length = 0;
  instanceUpdates.length = 0;
  warnings.length = 0;
  providerCalls.length = 0;
  createError = new Error("provider exploded");
  inspectStatus = "missing";
  inspectSequence = [];
  inspections.length = 0;
  startError = undefined;
  onInspect = undefined;
  onVmUpdate = undefined;
  inspectPricing = undefined;
  sshDenied = undefined;
});
afterEach(() => jest.useRealTimers());

describe.each([
  ["gcp", {}],
  ["nebius", {}],
  [
    "an after-create provider",
    { homeVolumeAttach: "after-create", stopKeepsInstance: false },
  ],
])("%s", (label, capabilities) => {
  const provider = label === "nebius" ? "nebius" : "gcp";

  it(`stops after ${PROVISION_FAILURE_LIMIT} spaced failures, with the error shown`, async () => {
    mockCapabilities = capabilities;
    vmRow = vm(provider);
    for (let i = 0; i < PROVISION_FAILURE_LIMIT - 1; i += 1) {
      await expect(startWork(spaced(i))).rejects.toThrow("provider exploded");
      expect(vmRow.desired_state).toBe("running");
    }
    await startWork(spaced(PROVISION_FAILURE_LIMIT - 1));
    expect(vmRow).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: provider exploded`,
    });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(instanceUpdates).toContainEqual(
      expect.objectContaining({ terminal_reason: "provision_failed" }),
    );
    expect(events.map((e) => e.action)).toContain("provision_failed");
    // what the start may have left is deleted the way the provider's stops
    // delete it, unless its stop keeps the instance (GCP)
    if (provider === "gcp" && !("stopKeepsInstance" in capabilities)) {
      expect(providerCalls.filter((call) => call !== "create")).toEqual([]);
    } else {
      expect(providerCalls).toContain("stop");
    }
    expect(
      warnings.some(
        ([message, details]) =>
          `${message}`.includes("could not be provisioned") &&
          details?.vm === "11111111",
      ),
    ).toBe(true);
  });

  it("(control) a success in between resets the count", async () => {
    mockCapabilities = capabilities;
    vmRow = vm(provider);
    await expect(startWork(spaced(0))).rejects.toThrow();
    await expect(startWork(spaced(1))).rejects.toThrow();
    expect(vmRow.metadata.provision_failures.count).toBe(2);
    // the VM became ready once: markReady writes readyVmMetadata
    vmRow = {
      ...vmRow,
      metadata: readyVmMetadata(vmRow.metadata, { public_ip: "1.2.3.4" }),
    };
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    await expect(startWork(spaced(2))).rejects.toThrow();
    expect(vmRow.desired_state).toBe("running");
    expect(vmRow.metadata.provision_failures.count).toBe(1);
  });
});

describe("a provider switched off", () => {
  it.each(["gcp", "nebius", "hyperstack"])(
    "%s: a VM requested to run creates nothing; it is stopped with the reason",
    async (provider) => {
      vmRow = vm(provider);
      const key = {
        gcp: "compute_vm_gcp_enabled",
        nebius: "project_hosts_nebius_enabled",
        hyperstack: "compute_vm_hyperstack_enabled",
      }[provider]!;
      mockSettings[key] = false;
      try {
        await startWork(spaced(0));
        expect(providerCalls).not.toContain("create");
        expect(providerCalls).not.toContain("start");
        expect(vmRow).toMatchObject({
          desired_state: "stopped",
          error: expect.stringMatching(
            /is turned off on this site, so nothing was created on it/,
          ),
        });
        expect(vmRow.metadata.provision_failures).toBeUndefined();
      } finally {
        mockSettings[key] = true;
      }
    },
  );

  it.each(["gcp", "nebius"])(
    "%s: an existing stopped instance is not started, machine-changed or given an address; the VM is stopped with the reason",
    async (provider) => {
      vmRow = vm(provider);
      inspectStatus = "stopped";
      const key = {
        gcp: "compute_vm_gcp_enabled",
        nebius: "project_hosts_nebius_enabled",
      }[provider]!;
      mockSettings[key] = false;
      try {
        await startWork(spaced(0));
        expect(providerCalls).not.toContain("start");
        expect(providerCalls).not.toContain("set machine type");
        expect(providerCalls).not.toContain("create");
        expect(vmRow).toMatchObject({
          desired_state: "stopped",
          error: expect.stringMatching(
            /is turned off on this site, so nothing was created on it/,
          ),
        });
      } finally {
        mockSettings[key] = true;
      }
    },
  );

  it("an instance seen running, then stopped on a later read: one observation decides, nothing is started", async () => {
    vmRow = { ...vm("gcp"), state: "starting" };
    inspectSequence = ["running", "stopped", "stopped"];
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await startWork(spaced(0)).catch(() => undefined);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(inspections).toEqual(["running"]);
    expect(providerCalls).not.toContain("start");
    expect(providerCalls).not.toContain("set machine type");
    expect(providerCalls).not.toContain("create");
  });

  it("(control) an instance seen running with the switch off is only marked ready", async () => {
    vmRow = { ...vm("gcp"), state: "starting", public_ip: "1.2.3.4" };
    inspectSequence = ["running", "running"];
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      // (it reaches markReady, whose host SSH setup this harness doesn't run)
      await startWork(spaced(0)).catch(() => undefined);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(inspections).toEqual(["running"]);
    expect(providerCalls).toEqual([]);
    // (not stopped: the ready path, not the refusal)
    expect(vmRow.desired_state).toBe("running");
    expect(`${vmRow.error ?? ""}`).not.toMatch(/turned off/);
  });

  it("(control) switched on, the same existing stopped instance is started", async () => {
    vmRow = vm("gcp");
    inspectStatus = "stopped";
    await startWork(spaced(0)).catch(() => undefined);
    expect(providerCalls).toContain("set machine type");
    expect(providerCalls).toContain("start");
  });

  it("switched off between the worker's check and the provider call: the backstop's refusal stops the VM, not counted as a failure", async () => {
    vmRow = vm("hyperstack");
    createError = new ProviderTurnedOffError("hyperstack");
    await startWork(spaced(0));
    expect(vmRow).toMatchObject({
      desired_state: "stopped",
      error: expect.stringMatching(/is turned off on this site/),
    });
    expect(vmRow.metadata.provision_failures).toBeUndefined();
  });

  it("(control) with the switch on, the same start reaches the provider", async () => {
    vmRow = vm("hyperstack");
    await expect(startWork(spaced(0))).rejects.toThrow("provider exploded");
    expect(providerCalls).toContain("create");
  });
});

describe("the switch turned off DURING a start", () => {
  // an existing stopped VM that was ready before (its SSH authorization is
  // then lost: the readiness check is denied, and the repair would replace
  // the instance)
  const wasReady = () => ({
    ...vm("gcp"),
    state: "stopped",
    ready_at: new Date("2026-11-01T00:00:00Z"),
    metadata: {
      ...vm("gcp").metadata,
      provider_generation_provisioning: false,
    },
  });
  const turnOff = () => (mockSettings.compute_vm_gcp_enabled = false);
  afterEach(() => {
    mockSettings.compute_vm_gcp_enabled = true;
  });
  // (GCP with SSH key sync, so the lost-SSH repair applies to it)
  beforeEach(() => {
    mockCapabilities = { sshKeySync: "ssh" };
  });

  const expectKeptRunning = () => {
    expect(providerCalls).toEqual(["set machine type", "start"]);
    expect(vmRow).toMatchObject({
      desired_state: "running",
      error: expect.stringMatching(
        /Permission denied \(publickey\).*the instance is kept/,
      ),
    });
    expect(vmRow.state).not.toMatch(/stopp/);
    expect(instanceUpdates).toEqual([]);
  };

  it("seen running, readiness denied, turned off at the repair's recovering write: the running instance is kept, not replaced, stopped or counted", async () => {
    vmRow = wasReady();
    inspectSequence = ["stopped", "running"];
    sshDenied = () => undefined;
    onVmUpdate = (patch) => {
      if (patch.state === "recovering") turnOff();
    };
    await startWork(spaced(0));
    expectKeptRunning();
    expect(vmRow.metadata.provision_failures).toBeUndefined();
  });

  it("seen running, turned off just before the repair's check, with two prior failures: kept, not counted as the third", async () => {
    vmRow = wasReady();
    vmRow.metadata.provision_failures = {
      count: 2,
      last_at: new Date(spaced(-1)).toISOString(),
      last_error: "earlier",
    };
    inspectSequence = ["stopped", "running"];
    sshDenied = turnOff;
    await startWork(spaced(0));
    expectKeptRunning();
    expect(vmRow.metadata.provision_failures.count).toBe(2);
  });

  it("a stopped instance, turned off during the first inspection: the machine-type change is refused; stopped with the reason, the work ends", async () => {
    vmRow = wasReady();
    inspectStatus = "stopped";
    onInspect = turnOff;
    await startWork(spaced(0));
    expect(providerCalls).toEqual([]);
    expect(vmRow).toMatchObject({
      desired_state: "stopped",
      error: expect.stringMatching(/is turned off on this site/),
    });
    expect(vmRow.state).not.toBe("failed");
    expect(vmRow.metadata.provision_failures).toBeUndefined();
  });

  it("an instance seen running whose reprice is refused (turned off during the inspection): kept running with the reason, not stopped", async () => {
    vmRow = { ...wasReady(), state: "starting", public_ip: "1.2.3.4" };
    inspectStatus = "running";
    inspectPricing = "spot";
    onInspect = turnOff;
    await startWork(spaced(0));
    expect(providerCalls).toEqual([]);
    expect(vmRow).toMatchObject({
      desired_state: "running",
      error: expect.stringMatching(/is turned off on this site/),
    });
    expect(vmRow.state).not.toMatch(/stopp|failed/);
  });
});

describe("course funding on a provider switched off", () => {
  const course = (binding?: any) => ({
    billing: {
      course_funding: {
        funding_epoch: "e1",
        source: {
          kind: "course",
          pool_id: "33333333-3333-4333-8333-333333333333",
          grant_id: "44444444-4444-4444-8444-444444444444",
        },
        ...(binding ? { binding } : {}),
      },
    },
  });
  beforeEach(() => {
    mockReserveCourseVmLaunch.mockClear();
    mockReserveCourseVolume.mockClear();
    mockEndCourseVolumeService.mockClear();
    volumeUpdates.length = 0;
  });

  it("an unlaunched course VM: nothing is reserved, nothing created; stopped with the reason", async () => {
    vmRow = { ...vm("gcp"), state: "requested", metadata: course() };
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await startWork(spaced(0));
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(mockReserveCourseVmLaunch).not.toHaveBeenCalled();
    expect(providerCalls).not.toContain("create");
    expect(vmRow.desired_state).toBe("stopped");
    expect(vmRow.error).toMatch(/is turned off on this site/);
  });

  it("an uncreated course volume: nothing is reserved; marked failed with the reason", async () => {
    volumeRow = {
      id: "55555555-5555-4555-8555-555555555555",
      name: "home",
      provider: "gcp",
      desired_state: "ready",
      state: "requested",
      ready_at: null,
      metadata: course(),
    };
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await handleComputeWork({
        id: "w",
        resource_kind: "volume",
        resource_id: volumeRow.id,
        action: "provision_volume",
        idempotency_key: "pv",
      } as any);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(mockReserveCourseVolume).not.toHaveBeenCalled();
    expect(volumeUpdates).toContainEqual(
      expect.objectContaining({
        state: "failed",
        error: expect.stringMatching(/is turned off on this site/),
      }),
    );
  });

  it("an uncreated course volume reached by reconcile work: nothing is reserved; marked failed", async () => {
    volumeRow = {
      id: "55555555-5555-4555-8555-555555555557",
      name: "home",
      provider: "gcp",
      desired_state: "ready",
      state: "requested",
      ready_at: null,
      metadata: course(),
    };
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await handleComputeWork({
        id: "w",
        resource_kind: "volume",
        resource_id: volumeRow.id,
        action: "reconcile_volume",
        idempotency_key: "rv",
      } as any);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(mockReserveCourseVolume).not.toHaveBeenCalled();
    expect(volumeUpdates).toContainEqual(
      expect.objectContaining({
        state: "failed",
        error: expect.stringMatching(/is turned off on this site/),
      }),
    );
  });

  it("a course volume reserved before the switch went off: its service is ended (the reservation settles)", async () => {
    volumeRow = {
      id: "55555555-5555-4555-8555-555555555556",
      name: "home",
      provider: "gcp",
      desired_state: "ready",
      state: "requested",
      ready_at: null,
      metadata: course({ authorized_until: "2027-01-01T00:00:00Z" }),
    };
    mockSettings.compute_vm_gcp_enabled = false;
    try {
      await handleComputeWork({
        id: "w",
        resource_kind: "volume",
        resource_id: volumeRow.id,
        action: "provision_volume",
        idempotency_key: "pv2",
      } as any);
    } finally {
      mockSettings.compute_vm_gcp_enabled = true;
    }
    expect(mockReserveCourseVolume).not.toHaveBeenCalled();
    expect(mockEndCourseVolumeService).toHaveBeenCalledTimes(1);
    expect(volumeUpdates).toContainEqual(
      expect.objectContaining({ state: "failed" }),
    );
  });
});

describe("what does not count", () => {
  it("failures closer than the reconcile interval count once", async () => {
    vmRow = vm("gcp");
    for (let i = 0; i < 5; i += 1) {
      await expect(startWork(T0 + i * 1000)).rejects.toThrow();
    }
    expect(vmRow.metadata.provision_failures.count).toBe(1);
    expect(vmRow.desired_state).toBe("running");
  });

  it("(control) a capacity error keeps its own handling", async () => {
    vmRow = vm("gcp");
    createError = new ComputeCapacityError("m", "R");
    await startWork(spaced(0));
    expect(vmRow.error).toMatch(/^no capacity in R for m right now/);
    expect(vmRow.metadata.provision_failures).toBeUndefined();
  });
});

describe("a start of an existing server that keeps failing", () => {
  it(`stops after ${PROVISION_FAILURE_LIMIT} spaced failures, not at reconcile pace forever`, async () => {
    vmRow = vm("hyperstack");
    inspectStatus = "error";
    startError = new Error("provider refused to start it");
    for (let i = 0; i < PROVISION_FAILURE_LIMIT - 1; i += 1) {
      await expect(startWork(spaced(i))).rejects.toThrow("refused");
      expect(vmRow.desired_state).toBe("running");
      expect(vmRow.metadata.provision_failures.count).toBe(i + 1);
    }
    inspectStatus = "missing";
    await startWork(spaced(PROVISION_FAILURE_LIMIT - 1));
    expect(vmRow).toMatchObject({
      desired_state: "stopped",
      error: expect.stringMatching(
        new RegExp(
          `^could not start after ${PROVISION_FAILURE_LIMIT} attempts`,
        ),
      ),
    });
  });

  it("a server in ERROR is no capacity: stopped at once, the reason said for the VM as recorded", async () => {
    vmRow = {
      ...vm("hyperstack"),
      region: "NORWAY-1",
      machine_type: "n3-RTX-A4000x1",
    };
    inspectStatus = "error";
    startError = new ComputeCapacityError(
      "",
      "",
      undefined,
      "hyperstack",
      "the new server went into ERROR",
    );
    await startWork(spaced(0));
    expect(vmRow.desired_state).toBe("stopped");
    expect(vmRow.error).toMatch(
      /^no capacity in Hyperstack NORWAY-1 for n3-RTX-A4000x1 right now \(the new server went into ERROR\)\. Start it again later/,
    );
    expect(vmRow.metadata.provision_failures).toBeUndefined();
    expect(instanceUpdates).toContainEqual(
      expect.objectContaining({ terminal_reason: "no_capacity" }),
    );
    // the failed server is deleted the way the VM's stops delete it
    expect(providerCalls).toContain("stop");
  });
});

describe("provisionFailureDecision", () => {
  it("counts spaced failures and gives up at the limit", () => {
    expect(provisionFailureDecision(undefined, T0)).toEqual({
      count: 1,
      counted: true,
      giveUp: false,
    });
    const last = { count: 2, last_at: new Date(T0).toISOString() };
    expect(provisionFailureDecision(last, T0 + 1000)).toEqual({
      count: 2,
      counted: false,
      giveUp: false,
    });
    expect(
      provisionFailureDecision(last, T0 + PROVISION_FAILURE_SPACING_MS),
    ).toEqual({ count: 3, counted: true, giveUp: true });
  });
});
