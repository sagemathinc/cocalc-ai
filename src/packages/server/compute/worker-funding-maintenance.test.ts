/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import {
  enforceComputeVmFunding,
  enforceComputeVolumeFunding,
  handleComputeWork,
  startComputeVmWorker,
} from "./worker";
import * as db from "./db";
import * as provider from "./provider";
import * as funding from "./funding/vm-funding";
import { releaseAbandonedCourseRestarts } from "./funding/vm-restart";
import { recoverTerminalCourseVmFunding } from "./funding/vm-worker-recovery";
import { recoverTerminalCourseVolumeFunding } from "./funding/volume-recovery";
import { finalizeSettledCourseFundingPools } from "./funding/pool-lifecycle-worker";
import { tellCloudHomeOwners } from "./cloud-home/notices";
import { deliverComputeResourceNotices } from "./funding/resource-notices";
import { processVmPersonalFundingHandoffs } from "./funding/vm-personal";
import { enqueueScheduledComputeStops } from "./scheduled-stop";
import { getComputeVmConfig } from "./config";
import * as volumes from "./volume-db";
import * as access from "./project-access";
import { listManagedVmDnsRecords } from "../cloud/dns";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import * as volumeFunding from "./funding/volume-funding";
import * as personalStopped from "./funding/personal-stopped";

jest.mock("./funding/unpaid-delete", () => ({
  ...jest.requireActual("./funding/unpaid-delete"),
  checkUnpaidDelete: async () => "go",
}));
jest.mock("./db");
jest.mock("./provider");
jest.mock("./config");
jest.mock("./volume-db");
jest.mock("./project-access");
jest.mock("../cloud/dns");
jest.mock("./orphans");
jest.mock("./schema", () => ({
  ensureComputeWorkQueueSchema: jest.fn(async () => {}),
  ensureComputeScheduledStopSchema: jest.fn(async () => {}),
}));
jest.mock("./scheduled-stop", () => ({
  enqueueScheduledComputeStops: jest.fn(async () => {}),
}));
jest.mock("./cloud-home/notices", () => ({
  tellCloudHomeOwners: jest.fn(async () => {}),
}));
jest.mock("./funding/vm-funding");
jest.mock("./funding/vm-restart");
jest.mock("./funding/vm-worker-recovery");
jest.mock("./funding/volume-funding");
jest.mock("./funding/volume-recovery");
jest.mock("./funding/vm-personal", () => ({
  processVmPersonalFundingHandoffs: jest.fn(async () => {}),
}));
jest.mock("./funding/pool-lifecycle-worker", () => ({
  finalizeSettledCourseFundingPools: jest.fn(async () => {}),
}));
jest.mock("./funding/resource-notices", () => ({
  deliverComputeResourceNotices: jest.fn(async () => {}),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
  withSessionAdvisoryLock: jest.fn(async ({ fn }) => fn()),
}));

function pendingVm() {
  return {
    id: "vm",
    owner_account_id: "owner",
    owning_bay_id: "bay",
    public_hostname: "vm.example.test",
    bootstrap_revision: 2,
    funding_mode: "account-prepaid",
    instance_generation: 1,
    provider: "nebius",
    state: "requested",
    desired_state: "running",
    metadata: {
      billing: { course_funding: { funding_epoch: "epoch", binding: {} } },
    },
  } as any;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-09-12T20:00:00Z"));
  jest
    .mocked(withSessionAdvisoryLock)
    .mockImplementation(async ({ fn }: any) => fn());
  jest
    .mocked(funding.hasCourseVmFunding)
    .mockImplementation((vm) => !!vm.metadata?.billing?.course_funding);
  jest.mocked(funding.enforceCourseVmFunding).mockResolvedValue(undefined);
  jest
    .mocked(funding.enqueueCourseFundingDeadlines)
    .mockResolvedValue(undefined);
  jest.mocked(recoverTerminalCourseVmFunding).mockResolvedValue(undefined);
  jest.mocked(recoverTerminalCourseVolumeFunding).mockResolvedValue(undefined);
  jest.mocked(processVmPersonalFundingHandoffs).mockResolvedValue(undefined);
  jest.mocked(finalizeSettledCourseFundingPools).mockResolvedValue(0);
  jest.mocked(deliverComputeResourceNotices).mockResolvedValue(undefined);
  jest.mocked(tellCloudHomeOwners).mockResolvedValue(undefined);
  jest.mocked(enqueueScheduledComputeStops).mockResolvedValue(0);
  jest.mocked(db.listComputeVmsForBillingEnforcement).mockResolvedValue([]);
  jest.mocked(db.listComputeVmsForEgressMetering).mockResolvedValue([]);
  jest.mocked(db.listComputeVmsForInventory).mockResolvedValue([]);
  jest.mocked(db.claimComputeWork).mockResolvedValue([]);
  jest.mocked(volumes.listComputeVolumesForInventory).mockResolvedValue([]);
  jest.mocked(access.listComputeVmProjectAccess).mockResolvedValue([]);
  jest
    .mocked(provider.listProviderComputeInventory)
    .mockResolvedValue({ instances: [], disks: [], addresses: [] } as any);
  jest.mocked(getComputeVmConfig).mockResolvedValue({} as any);
  jest.mocked(listManagedVmDnsRecords).mockResolvedValue([]);
});
afterEach(() => {
  jest.useRealTimers();
});

it("does not meter or stop an admitted VM that has not reached a provider lifecycle edge", async () => {
  jest
    .mocked(db.listComputeVmsForBillingEnforcement)
    .mockResolvedValue([pendingVm()]);
  jest
    .mocked(funding.meterCourseVm)
    .mockRejectedValue(new Error("VM reservation has not been dispatched."));
  await enforceComputeVmFunding();
  expect(funding.enforceCourseVmFunding).toHaveBeenCalled();
  expect(funding.meterCourseVm).not.toHaveBeenCalled();
  expect(funding.queueCourseVmEnforcement).not.toHaveBeenCalled();
});

it("keeps settlement failures separate from service authorization", async () => {
  const vm = { ...pendingVm(), ready_at: new Date() };
  jest.mocked(db.listComputeVmsForBillingEnforcement).mockResolvedValue([vm]);
  jest
    .mocked(funding.meterCourseVm)
    .mockRejectedValue(new Error("meter retry"));
  await enforceComputeVmFunding();
  expect(funding.meterCourseVm).toHaveBeenCalledWith(vm);
  expect(funding.queueCourseVmEnforcement).not.toHaveBeenCalled();
  jest.mocked(funding.enforceCourseVmFunding).mockResolvedValue("stop");
  await enforceComputeVmFunding();
  expect(funding.queueCourseVmEnforcement).toHaveBeenCalledWith(vm, "stop");
});

it("claims queued cleanup while funding is pending and never overlaps the pending pass", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const vm = { ...pendingVm(), ready_at: new Date() };
  jest.mocked(db.listComputeVmsForBillingEnforcement).mockResolvedValue([vm]);
  jest.mocked(funding.enforceCourseVmFunding).mockImplementation(async () => {
    await blocked;
    return undefined;
  });
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(2_000);
    expect(funding.enforceCourseVmFunding).toHaveBeenCalledTimes(1);
    expect(deliverComputeResourceNotices).toHaveBeenCalled();
    const claims = jest.mocked(db.claimComputeWork).mock.calls.length;
    let deleting = {
      ...pendingVm(),
      id: "cleanup-vm",
      desired_state: "deleted",
      state: "deleting",
    };
    jest.mocked(db.getComputeVmById).mockImplementation(async () => deleting);
    jest.mocked(db.updateComputeVm).mockImplementation(async (_, patch) => {
      deleting = { ...deleting, ...patch };
      return deleting;
    });
    jest
      .mocked(db.updateComputeVmIf)
      .mockImplementation(async (_, applies, updates) => {
        if (!applies(deleting as any))
          return { vm: deleting as any, applied: false };
        deleting = { ...deleting, ...(updates(deleting as any) as any) };
        return { vm: deleting as any, applied: true };
      });
    jest.mocked(db.claimComputeWork).mockResolvedValueOnce([
      {
        id: "cleanup-work",
        attempt: 1,
        resource_kind: "vm",
        resource_id: deleting.id,
        action: "delete",
      } as any,
    ]);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(db.claimComputeWork).toHaveBeenCalledTimes(claims + 30);
    expect(funding.enforceCourseVmFunding).toHaveBeenCalledTimes(1);
    expect(funding.enqueueCourseFundingDeadlines).toHaveBeenCalled();
    expect(enqueueScheduledComputeStops).toHaveBeenCalled();
    expect(processVmPersonalFundingHandoffs).toHaveBeenCalled();
    expect(recoverTerminalCourseVmFunding).toHaveBeenCalled();
    expect(provider.deleteProviderComputeVm).toHaveBeenCalled();
    expect(db.finishComputeWork).toHaveBeenCalledWith({
      id: "cleanup-work",
      worker_id: expect.any(String),
      attempt: 1,
      state: "done",
    });
    expect(deleting.state).toBe("deleted");
    release();
    await jest.advanceTimersByTimeAsync(16_000);
    expect(funding.enforceCourseVmFunding).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    release();
    await jest.advanceTimersByTimeAsync(0);
  }
});

it("claims work while egress and provider inventory calls are pending, preserving their single-flight locks", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  jest
    .mocked(db.listComputeVmsForEgressMetering)
    .mockImplementation(async () => {
      await blocked;
      return [];
    });
  jest
    .mocked(provider.listProviderComputeInventory)
    .mockImplementation(async () => {
      await blocked;
      return { instances: [], disks: [], addresses: [] } as any;
    });
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    expect(db.claimComputeWork).toHaveBeenCalled();
    // The live enforcement pass and finalized billing pass have independent
    // single-flight locks and may both be waiting on the provider query.
    expect(db.listComputeVmsForEgressMetering).toHaveBeenCalledTimes(2);
    expect(provider.listProviderComputeInventory).toHaveBeenCalledTimes(1);
    expect(withSessionAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({ lockKey: "managed-compute-egress-meter" }),
    );
    expect(withSessionAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({ lockKey: "managed-compute-live-egress" }),
    );
  } finally {
    stop();
    release();
    await jest.advanceTimersByTimeAsync(0);
  }
});

it("looks for abandoned restarts every five minutes, also if one look fails", async () => {
  const release = jest
    .mocked(releaseAbandonedCourseRestarts)
    .mockRejectedValueOnce(new Error("no database"));
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(4 * 60_000);
    expect(release).toHaveBeenCalledTimes(1);
    expect(
      jest.mocked(recoverTerminalCourseVmFunding).mock.calls.length,
    ).toBeGreaterThan(10);
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    await jest.advanceTimersByTimeAsync(0);
  }
});

it("closes the billing of deleted VMs in a locked pass of its own that never overlaps itself", async () => {
  let release!: () => void;
  const blocked = new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
  });
  const next = jest
    .mocked(db.nextDeletedComputeVmWithUnclosedBilling)
    .mockReturnValue(blocked);
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(60_000);
    expect(next).toHaveBeenCalledTimes(1);
    expect(withSessionAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({ lockKey: "managed-compute-deleted-billing" }),
    );
    const claims = jest.mocked(db.claimComputeWork).mock.calls.length;
    release();
    await jest.advanceTimersByTimeAsync(16_000);
    expect(next).toHaveBeenCalledTimes(2);
    expect(db.claimComputeWork).toHaveBeenCalledTimes(claims + 8);
  } finally {
    stop();
    release();
    await jest.advanceTimersByTimeAsync(0);
  }
});

it("closes the billing of deleted volumes on every pass, one pass at a time", async () => {
  let release!: () => void;
  const blocked = new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
  });
  const next = jest
    .mocked(volumes.nextDeletedComputeVolumeWithUnclosedBilling)
    .mockImplementation(async () => await blocked);
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(60_000);
    expect(next).toHaveBeenCalledTimes(1);
    expect(withSessionAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({
        lockKey: "managed-compute-deleted-volume-billing",
      }),
    );
    release();
    await jest.advanceTimersByTimeAsync(31_000);
    expect(next.mock.calls.length).toBeGreaterThanOrEqual(2);
  } finally {
    stop();
    release();
    await jest.advanceTimersByTimeAsync(0);
  }
});

it("tells owners about their cloud /home once a minute, in a locked pass that never overlaps itself", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    const passes = jest.mocked(tellCloudHomeOwners).mock.calls.length;
    expect(passes).toBeGreaterThanOrEqual(9);
    expect(passes).toBeLessThanOrEqual(11);
    expect(withSessionAdvisoryLock).toHaveBeenCalledWith(
      expect.objectContaining({
        lockKey: "managed-compute-cloud-home-notices",
      }),
    );
    jest.mocked(tellCloudHomeOwners).mockReturnValue(blocked);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(tellCloudHomeOwners).toHaveBeenCalledTimes(passes + 1);
    // (one that fails doesn't end them)
    jest
      .mocked(tellCloudHomeOwners)
      .mockRejectedValue(new Error("no database"));
    release();
    await jest.advanceTimersByTimeAsync(3 * 60_000);
    expect(
      jest.mocked(tellCloudHomeOwners).mock.calls.length,
    ).toBeGreaterThanOrEqual(passes + 3);
  } finally {
    stop();
    release();
    await jest.advanceTimersByTimeAsync(0);
  }
});

it("queues what a volume's billing still owes once a minute, though the funding pass runs four times as often", async () => {
  const volume = {
    id: "volume",
    role: "home",
    funding_mode: "site-funded",
    provider: "gcp",
    state: "ready",
    desired_state: "ready",
    ready_at: null,
    attachment_generation: 0,
    metadata: { billing: {} },
  } as any;
  jest
    .mocked(volumes.listComputeVolumesForInventory)
    .mockResolvedValue([volume]);
  // (read only to queue the follow-ups here: no work is claimed)
  jest.mocked(volumes.getComputeVolumeById).mockResolvedValue(volume);
  const stop = startComputeVmWorker();
  try {
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(
      jest.mocked(volumes.listComputeVolumesForInventory).mock.calls.length,
    ).toBeGreaterThanOrEqual(38);
    const runs = jest.mocked(volumes.getComputeVolumeById).mock.calls.length;
    expect(runs).toBeGreaterThanOrEqual(9);
    expect(runs).toBeLessThanOrEqual(11);
  } finally {
    stop();
  }
});

describe("a volume's funding", () => {
  const pass = async (kind: string) => {
    const volume = {
      id: "volume",
      role: "home",
      state: "ready",
      desired_state: "ready",
      funding_mode: "account-prepaid",
      metadata: {
        billing: { course_funding: { binding: { source: { kind } } } },
      },
    } as any;
    jest.mocked(volumeFunding.hasCourseVolumeFunding).mockReturnValue(true);
    jest
      .mocked(volumes.listComputeVolumesForInventory)
      .mockResolvedValue([volume]);
    const end = jest
      .spyOn(personalStopped, "endPersonalVolumeFunding")
      .mockRejectedValue(new Error("the database doesn't answer"));
    await enforceComputeVolumeFunding({ follow_ups: false });
    return { volume, end };
  };

  it("is enforced for a course's without asking whether its owner's agreement ends", async () => {
    const { volume, end } = await pass("course");
    expect(end).not.toHaveBeenCalled();
    expect(volumeFunding.enforceCourseVolumeFunding).toHaveBeenCalledWith(
      volume,
    );
  });

  it("asks that for one that its owner pays for", async () => {
    const { end } = await pass("personal");
    expect(end).toHaveBeenCalledWith("volume");
    expect(volumeFunding.enforceCourseVolumeFunding).not.toHaveBeenCalled();
  });
});

it("completes provider deletion without requiring a missing binding or an available payer", async () => {
  let vm = { ...pendingVm(), desired_state: "deleted", state: "deleting" };
  vm.metadata.billing.course_funding.binding = undefined;
  jest.mocked(db.getComputeVmById).mockImplementation(async () => vm);
  jest.mocked(db.updateComputeVm).mockImplementation(async (_, patch) => {
    vm = { ...vm, ...patch };
    return vm;
  });
  jest
    .mocked(db.updateComputeVmIf)
    .mockImplementation(async (_, applies, updates) => {
      if (!applies(vm as any)) return { vm: vm as any, applied: false };
      vm = { ...vm, ...(updates(vm as any) as any) };
      return { vm: vm as any, applied: true };
    });
  jest
    .mocked(funding.meterCourseVm)
    .mockRejectedValue(new Error("payer unavailable"));
  await handleComputeWork({
    resource_kind: "vm",
    resource_id: vm.id,
    action: "delete",
  } as any);
  expect(provider.deleteProviderComputeVm).toHaveBeenCalled();
  expect(vm.state).toBe("deleted");
  expect(vm.deleted_at).toBeInstanceOf(Date);
  expect(funding.reserveCourseVmLaunch).not.toHaveBeenCalled();
  expect(funding.meterCourseVm).not.toHaveBeenCalled();
});

it("ignores cleanup work carrying an obsolete funding epoch", async () => {
  jest.mocked(db.getComputeVmById).mockResolvedValue(pendingVm());
  await handleComputeWork({
    resource_kind: "vm",
    resource_id: "vm",
    action: "delete",
    payload: { funding_epoch: "old-epoch" },
  } as any);
  expect(provider.deleteProviderComputeVm).not.toHaveBeenCalled();
  expect(funding.reserveCourseVmLaunch).not.toHaveBeenCalled();
});

it.each([true, false])(
  "observes retained storage without provisioning or resizing (present=%s)",
  async (present) => {
    const volume = {
      id: "volume",
      role: "home",
      funding_mode: "account-prepaid",
      owner_account_id: "owner",
      owning_bay_id: "bay",
      provider: "gcp",
      state: "failed",
      desired_state: "ready",
      size_gb: 10,
      desired_size_gb: 10,
      ready_at: new Date(),
      attached_vm_id: null,
      attachment_generation: 2,
      metadata: {
        billing: {
          course_funding: {
            funding_epoch: "epoch",
            binding: {},
            service_ended_at: new Date().toISOString(),
          },
        },
      },
    } as any;
    const query = jest.fn().mockResolvedValue({ rows: [] });
    jest.mocked(getPool).mockReturnValue({ query } as any);
    jest.mocked(volumes.getComputeVolumeById).mockResolvedValue(volume);
    jest.mocked(volumeFunding.hasCourseVolumeFunding).mockReturnValue(true);
    const refusal = Error("Protected storage");
    jest
      .mocked(volumeFunding.requireCourseVolumeService)
      .mockRejectedValue(refusal);
    jest
      .mocked(provider.inspectProviderComputeVolume)
      .mockResolvedValue(
        present ? ({ size_gb: 10, users: [] } as any) : undefined,
      );
    await handleComputeWork({
      resource_kind: "volume",
      resource_id: volume.id,
      action: "reconcile_volume",
    } as any);
    expect(volumeFunding.courseVolumeCheckFailed).toHaveBeenCalledWith(
      volume,
      refusal,
    );
    expect(provider.inspectProviderComputeVolume).toHaveBeenCalledWith(volume);
    expect(provider.ensureProviderComputeVolume).not.toHaveBeenCalled();
    expect(provider.resizeProviderComputeVolume).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("AND attachment_generation=$6"),
      expect.arrayContaining([
        volume.id,
        present ? "ready" : "failed",
        "epoch",
        2,
      ]),
    );
    expect(query.mock.calls[0][0]).toContain("service_ended_at}' IS NOT NULL");
  },
);

it("leaves a site-funded VM's usage to what began since the pass listed it", async () => {
  const listed = {
    ...pendingVm(),
    funding_mode: "site-funded",
    state: "ready",
    metadata: {},
  };
  jest
    .mocked(db.listComputeVmsForBillingEnforcement)
    .mockResolvedValue([listed]);
  for (const now of [
    { state: "stopping", desired_state: "stopped" },
    { state: "deleting", desired_state: "deleted" },
    // (or to the change of its funding, which ends the site's part)
    { funding_mode: "account-prepaid" },
  ]) {
    jest.mocked(db.getComputeVmById).mockResolvedValue({ ...listed, ...now });
    await enforceComputeVmFunding();
  }
  expect(db.getComputeVmById).toHaveBeenCalledTimes(3);
  expect(getPool).not.toHaveBeenCalled();
  expect(db.updateComputeVm).not.toHaveBeenCalled();
});
