/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The temporary code block (providers/hyperstack-block) in the worker, with
// the API key set AND compute_vm_hyperstack_enabled on:
//   - queued work on an existing Hyperstack VM or volume (every action) is
//     refused before any provider call or write, and the work loop fails the
//     job with the reason while leaving the VM or volume row untouched;
//   - the inventory pass doesn't reconcile Hyperstack VMs or volumes, nor
//     resolve their recorded orphans; the observation pass doesn't observe
//     them; unfunded Hyperstack resources aren't marked stopping/deleting.
// Nothing here replaces the block. Nebius rows are the controls.

import {
  enforceComputeVmFunding,
  handleComputeWork,
  reconcileComputeProviderInventory,
  startComputeVmWorker,
} from "./worker";
import * as db from "./db";
import * as provider from "./provider";
import * as volumes from "./volume-db";
import * as funding from "./funding/vm-funding";
import * as volumeFunding from "./funding/volume-funding";
import * as orphans from "./orphans";
import { getComputeVmConfig } from "./config";
import { listManagedVmDnsRecords } from "../cloud/dns";
import { withSessionAdvisoryLock } from "@cocalc/database/pool";
import * as admission from "@cocalc/server/project-host/admission";
import * as enforcement from "@cocalc/server/project-host/spend-enforcement";
import { HYPERSTACK_BLOCKED } from "./providers/hyperstack-switch";
import { recoverTerminalCourseVmFunding } from "./funding/vm-worker-recovery";
import { recoverTerminalCourseVolumeFunding } from "./funding/volume-recovery";

jest.mock("./db");
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
  isComputeVolumeV2: () => true,
}));
jest.mock("./provider");
jest.mock("./config");
jest.mock("./volume-db");
jest.mock("./project-access");
jest.mock("../cloud/dns");
jest.mock("./orphans");
jest.mock("./funding/vm-funding");
jest.mock("./funding/vm-worker-recovery");
jest.mock("./funding/volume-funding");
jest.mock("./funding/volume-recovery");
jest.mock("@cocalc/server/project-host/admission");
jest.mock("@cocalc/server/project-host/spend-enforcement", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend-enforcement"),
  evaluateDedicatedHostBillingEnforcement: jest.fn(),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async () => {},
}));
// (plain functions, so that resetting the mocks keeps them)
jest.mock("./work-lease", () => ({
  ...jest.requireActual("./work-lease"),
  runWithComputeWorkLease: async (_lease: any, fn: any) => await fn(),
  markCurrentComputeWorkLeaseCompleted: () => {},
  markCurrentComputeWorkLeaseLost: () => {},
}));
jest.mock("./schema", () => ({
  ensureComputeWorkQueueSchema: async () => {},
  ensureComputeScheduledStopSchema: async () => {},
}));
jest.mock("./scheduled-stop", () => ({
  enqueueScheduledComputeStops: async () => 0,
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  sweepComputeVmSshIdentityTempDirs: async () => 0,
  deleteSshIdentitiesOfDeletedComputeVms: async () => 0,
}));
jest.mock("./funding/vm-personal", () => ({
  processVmPersonalFundingHandoffs: async () => {},
}));
jest.mock("./funding/pool-lifecycle-worker", () => ({
  finalizeSettledCourseFundingPools: async () => 0,
}));
jest.mock("./funding/resource-notices", () => ({
  deliverComputeResourceNotices: async () => {},
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
  withSessionAdvisoryLock: jest.fn(async ({ fn }: any) => fn()),
}));
// key set and Hyperstack turned on
jest.mock("./providers/hyperstack-catalog", () => ({
  ...jest.requireActual("./providers/hyperstack-catalog"),
  getHyperstackComputeSettings: async () => ({
    apiKey: "synthetic-key",
    enabled: true,
  }),
}));

const VM_ID = "11111111-1111-4111-8111-111111111111";
const VOLUME_ID = "33333333-3333-4333-8333-333333333333";
const hyperstackVm = (overrides: any = {}) => ({
  id: VM_ID,
  name: "gpu-box",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  provider: "hyperstack",
  region: "CANADA-1",
  machine_type: "n3-A100x1",
  provider_instance_id: "7",
  boot_disk_id: "cocalc-vm-boot",
  state: "ready",
  desired_state: "running",
  desired_pricing_model: "on_demand",
  effective_pricing_model: "on_demand",
  funding_mode: "account-prepaid",
  instance_generation: 1,
  billing_updated_at: new Date(),
  ready_at: new Date("2026-12-01T00:00:00Z"),
  // a scheduled stop that is due: the block precedes it too
  stop_at: new Date("2026-12-01T00:00:00Z"),
  home_volume_id: VOLUME_ID,
  metadata: {
    billing: { running_rates: { on_demand: { hourly_cost_usd: "1.00" } } },
  },
  ...overrides,
});
const hyperstackVolume = (overrides: any = {}) => ({
  id: VOLUME_ID,
  name: "home",
  owner_account_id: "22222222-2222-4222-8222-222222222222",
  provider: "hyperstack",
  provider_disk_id: "cocalc-vol-home",
  region: "CANADA-1",
  state: "ready",
  desired_state: "ready",
  size_gb: 50,
  ready_at: new Date("2026-12-01T00:00:00Z"),
  attached_vm_id: null,
  attachment_state: "detached",
  funding_mode: "account-prepaid",
  metadata: {},
  ...overrides,
});

/** every write or enqueue a refused job must not make */
const writes = () => [
  ...jest.mocked(db.updateComputeVm).mock.calls,
  ...jest.mocked(db.appendComputeEvent).mock.calls,
  ...jest.mocked(db.enqueueComputeWork).mock.calls,
  ...jest.mocked(volumes.updateComputeVolume).mock.calls,
  ...jest.mocked(volumes.appendComputeVolumeEvent).mock.calls,
];
/** every provider call */
const providerCalls = () =>
  Object.entries(provider).flatMap(([name, fn]) =>
    jest.isMockFunction(fn) && fn.mock.calls.length ? [name] : [],
  );

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(withSessionAdvisoryLock)
    .mockImplementation(async ({ fn }: any) => fn());
  jest.mocked(getComputeVmConfig).mockResolvedValue({
    environment: "test",
    unfunded_volume_delete_days: 0,
    unfunded_volume_max_exposure_usd: 0,
  } as any);
  jest.mocked(db.getComputeVmById).mockResolvedValue(hyperstackVm() as any);
  jest
    .mocked(volumes.getComputeVolumeById)
    .mockResolvedValue(hyperstackVolume() as any);
  jest.mocked(db.claimComputeWork).mockResolvedValue([]);
  jest
    .mocked(funding.enqueueCourseFundingDeadlines)
    .mockResolvedValue(undefined as any);
  jest
    .mocked(volumeFunding.enqueueCourseVolumeDeadlines)
    .mockResolvedValue(undefined as any);
  jest.mocked(recoverTerminalCourseVmFunding).mockResolvedValue(undefined);
  jest
    .mocked(recoverTerminalCourseVolumeFunding)
    .mockResolvedValue(undefined as any);
  jest.mocked(db.finishComputeWork).mockResolvedValue(true as any);
  jest.mocked(db.listComputeVmsForBillingEnforcement).mockResolvedValue([]);
  jest.mocked(db.listComputeVmsForEgressMetering).mockResolvedValue([]);
  jest.mocked(db.listComputeVmsForInventory).mockResolvedValue([]);
  jest.mocked(volumes.listComputeVolumesForInventory).mockResolvedValue([]);
  jest.mocked(listManagedVmDnsRecords).mockResolvedValue([]);
  jest.mocked(provider.listProviderComputeInventory).mockResolvedValue({
    instances: [],
    disks: [],
    addresses: [],
    disks_observed: true,
    addresses_observed: true,
  } as any);
});

const work = (resource_kind: "vm" | "volume", action: string) =>
  handleComputeWork({
    id: "work-1",
    resource_kind,
    resource_id: resource_kind === "vm" ? VM_ID : VOLUME_ID,
    action,
    attempt: 1,
    idempotency_key: `${action}-1`,
  } as any);

describe("queued work on an existing Hyperstack resource", () => {
  it.each([
    "provision",
    "start",
    "stop",
    "delete",
    "reconcile",
    "reconcile_ssh_access",
    "funding_transition",
    "probe_spot",
  ])("VM %s: refused, no provider call, nothing written", async (action) => {
    await expect(work("vm", action)).rejects.toThrow(HYPERSTACK_BLOCKED);
    expect(providerCalls()).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it.each([
    "provision_volume",
    "resize_volume",
    "delete_volume",
    "reconcile_volume",
    "funding_transition",
  ])(
    "volume %s: refused, no provider call, nothing written",
    async (action) => {
      await expect(work("volume", action)).rejects.toThrow(HYPERSTACK_BLOCKED);
      expect(providerCalls()).toEqual([]);
      expect(writes()).toEqual([]);
    },
  );

  it("(control) a Nebius VM's stop is not refused", async () => {
    jest
      .mocked(db.getComputeVmById)
      .mockResolvedValue(
        hyperstackVm({ provider: "nebius", stop_at: null }) as any,
      );
    await work("vm", "stop").catch(() => undefined);
    expect(providerCalls().length + writes().length).toBeGreaterThan(0);
  });
});

describe("the work loop", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    ["vm", "stop"],
    ["vm", "delete"],
    ["volume", "delete_volume"],
  ] as const)(
    "a claimed %s %s job fails with the reason; the row is untouched",
    async (resource_kind, action) => {
      jest.mocked(db.claimComputeWork).mockResolvedValueOnce([
        {
          id: "work-1",
          resource_kind,
          resource_id: resource_kind === "vm" ? VM_ID : VOLUME_ID,
          action,
          attempt: 1,
          idempotency_key: `${action}-1`,
        } as any,
      ]);
      const stop = startComputeVmWorker();
      try {
        await jest.advanceTimersByTimeAsync(100);
      } finally {
        stop();
      }
      expect(db.finishComputeWork).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "work-1",
          state: "failed",
          error: expect.stringContaining(HYPERSTACK_BLOCKED),
        }),
      );
      expect(writes()).toEqual([]);
      expect(providerCalls()).not.toContain("stopProviderComputeVm");
      expect(providerCalls()).not.toContain("deleteProviderComputeVm");
      expect(providerCalls()).not.toContain("deleteProviderComputeVolume");
    },
  );

  it("the observation and egress metering passes skip a Hyperstack VM", async () => {
    jest
      .mocked(db.listComputeVmsForInventory)
      .mockResolvedValue([hyperstackVm()] as any);
    jest
      .mocked(db.listComputeVmsForEgressMetering)
      .mockResolvedValue([
        hyperstackVm({ created_at: new Date("2026-11-01T00:00:00Z") }),
      ] as any);
    const stop = startComputeVmWorker();
    try {
      await jest.advanceTimersByTimeAsync(100);
    } finally {
      stop();
    }
    expect(provider.inspectProviderComputeVm).not.toHaveBeenCalled();
    expect(db.updateComputeVmProviderObservation).not.toHaveBeenCalled();
    expect(provider.getProviderComputePublicEgressBytes).not.toHaveBeenCalled();
    expect(db.updateComputeVmEgressMetadata).not.toHaveBeenCalled();
  });
});

describe("maintenance passes", () => {
  it("inventory: Hyperstack rows aren't reconciled, their orphans aren't resolved", async () => {
    const nebius = hyperstackVm({
      id: "44444444-4444-4444-8444-444444444444",
      provider: "nebius",
    });
    jest
      .mocked(db.listComputeVmsForInventory)
      .mockResolvedValue([hyperstackVm(), nebius] as any);
    jest
      .mocked(volumes.listComputeVolumesForInventory)
      .mockResolvedValue([hyperstackVolume()] as any);
    await reconcileComputeProviderInventory();
    const enqueued = jest
      .mocked(db.enqueueComputeWork)
      .mock.calls.map(([w]) => w.resource_id);
    // (control) the missing Nebius instance is reconciled
    expect(enqueued).toEqual([nebius.id]);
    expect(orphans.resolveAbsentComputeOrphans).toHaveBeenCalledWith(
      [],
      ["instance", "boot_disk", "address"],
      ["hyperstack"],
    );
    const listed = jest.mocked(provider.listProviderComputeInventory).mock
      .calls[0][0];
    expect(listed.vms.map((v) => v.provider)).toEqual(["nebius"]);
    expect(listed.volumes).toEqual([]);
  });

  it("funding: an unfunded Hyperstack VM isn't marked stopping or deleting", async () => {
    jest
      .mocked(db.listComputeVmsForBillingEnforcement)
      .mockResolvedValue([hyperstackVm({ stop_at: null })] as any);
    jest.mocked(funding.hasCourseVmFunding).mockReturnValue(false);
    jest
      .mocked(admission.getDedicatedHostPolicySnapshotForAccount)
      .mockResolvedValue({} as any);
    jest
      .mocked(admission.applyDedicatedHostFundingModeOverride)
      .mockReturnValue({} as any);
    jest
      .mocked(enforcement.evaluateDedicatedHostBillingEnforcement)
      .mockReturnValue({ action: "stop" } as any);
    await enforceComputeVmFunding();
    expect(db.updateComputeVm).not.toHaveBeenCalled();
    expect(db.enqueueComputeWork).not.toHaveBeenCalled();
    // (control) the same VM on Nebius is stopped
    jest
      .mocked(db.listComputeVmsForBillingEnforcement)
      .mockResolvedValue([
        hyperstackVm({ provider: "nebius", stop_at: null }),
      ] as any);
    await enforceComputeVmFunding();
    expect(db.updateComputeVm).toHaveBeenCalledWith(
      VM_ID,
      expect.objectContaining({ desired_state: "stopped" }),
    );
  });

  it("funding: an unfunded Hyperstack volume isn't marked deleting", async () => {
    jest.useFakeTimers();
    try {
      jest
        .mocked(volumes.listComputeVolumesForInventory)
        .mockResolvedValue([hyperstackVolume()] as any);
      jest.mocked(volumeFunding.hasCourseVolumeFunding).mockReturnValue(false);
      jest
        .mocked(admission.getDedicatedHostPolicySnapshotForAccount)
        .mockResolvedValue({} as any);
      jest
        .mocked(admission.applyDedicatedHostFundingModeOverride)
        .mockReturnValue({} as any);
      jest
        .mocked(admission.selectDedicatedHostFundingLane)
        .mockReturnValue("credit" as any);
      const stop = startComputeVmWorker();
      try {
        await jest.advanceTimersByTimeAsync(2_100);
      } finally {
        stop();
      }
      expect(volumes.updateComputeVolume).toHaveBeenCalled();
      for (const [, patch] of jest.mocked(volumes.updateComputeVolume).mock
        .calls) {
        expect(patch).not.toHaveProperty("state");
        expect(patch).not.toHaveProperty("desired_state");
      }
      expect(db.enqueueComputeWork).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
