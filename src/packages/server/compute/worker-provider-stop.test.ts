/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Provider stop capabilities in the worker: whether a delete stops the
// instance first, and the bounded re-stop of an instance the provider
// reports stopped but not released (and so still billed).

const STOP_REACHED = "provider stop reached";
const ACCESS_SYNC_REACHED = "project access sync reached";
let vmRow: any;
// (whether the mocked VM carries the system's legacy deletion mark)
let legacyMarked = false;
let capabilityOverrides: Record<string, unknown> = {};
const updateComputeVm = jest.fn(async (_id: string, patch: any) => {
  vmRow = { ...vmRow, ...patch };
  return vmRow;
});
const observations: Record<string, unknown>[] = [];
const updateComputeVmProviderObservation = jest.fn(
  async (_id: string, observation: Record<string, unknown>) => {
    observations.push(observation);
    vmRow = {
      ...vmRow,
      metadata: {
        ...(vmRow.metadata ?? {}),
        provider_observation: {
          ...(vmRow.metadata?.provider_observation ?? {}),
          ...observation,
        },
      },
    };
    return vmRow;
  },
);
const enqueueExpired = jest.fn(async (_limit: number, id?: string) => {
  if (
    vmRow.id === id &&
    vmRow.desired_state === "running" &&
    vmRow.expires_at &&
    vmRow.expires_at.valueOf() <= Date.now()
  ) {
    vmRow = {
      ...vmRow,
      desired_state: "stopped",
      error: "lease expired",
      metadata: {
        ...(vmRow.metadata ?? {}),
        system_end: { reason: "lease_expired" },
      },
    };
    return 1;
  }
  return 0;
});
const inspectProviderComputeVm = jest.fn();
const stopProviderComputeVm = jest.fn(async () => {
  throw new Error(STOP_REACHED);
});
const listComputeVmProjectAccess = jest.fn(async () => {
  throw new Error(ACCESS_SYNC_REACHED);
});

jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...capabilityOverrides,
    }),
  };
});
// the stop's intent check reads the VM as the lock would (here: the mocked db)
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
  updateComputeVmProviderObservation: (...a: any[]) =>
    (updateComputeVmProviderObservation as any)(...a),
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
  // (the expiry sweep's locked step for one VM, against this mock)
  enqueueExpiredComputeVms: (...a: any[]) => (enqueueExpired as any)(...a),
  // (the provenance query, against this mock: a legacy key on the VM's work
  //  stands for the system's mark; an explicit deletion carries a marker)
  decideVmDeletion: async (id: string) => {
    if (vmRow.id !== id || vmRow.desired_state !== "deleted")
      return { decision: "keep", reverted: false };
    const md = vmRow.metadata ?? {};
    if (!md.cloud_home_on_delete && !md.delete_requested_by && legacyMarked) {
      vmRow = { ...vmRow, desired_state: "stopped", state: "stopping" };
      return { decision: "keep", reverted: true };
    }
    return { decision: "delete", row: vmRow };
  },
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: (...a: any[]) =>
    (listComputeVmProjectAccess as any)(...a),
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: (...a: any[]) =>
    (inspectProviderComputeVm as any)(...a),
  stopProviderComputeVm: (...a: any[]) => (stopProviderComputeVm as any)(...a),
}));

import { handleComputeWork } from "./worker";
import {
  INCOMPLETE_STOP_ERROR,
  INCOMPLETE_STOP_RETRY_LIMIT,
} from "./provider-change-modes";

function gcpVm(overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider: "gcp",
    region: "us-west1",
    zone: "us-west1-a",
    machine_type: "n2-standard-4",
    provider_instance_id: "instance-1",
    cpu: 4,
    ram_gb: 16,
    gpu_type: null,
    gpu_count: 0,
    boot_disk_gb: 20,
    state: "stopped",
    desired_state: "stopped",
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    ssh_user: "user",
    public_ip: null,
    error: null,
    metadata: {},
    ...overrides,
  };
}

function observedStopped(metadata: Record<string, unknown> = {}) {
  return {
    status: "stopped",
    instance: {
      instance_id: "instance-1",
      status: "SHUTOFF",
      metadata: { provider_state: "SHUTOFF", ...metadata },
    },
  };
}

const work = (action: string) =>
  handleComputeWork({
    id: "work-1",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action,
    idempotency_key: `${action}-1`,
  } as any);

beforeEach(() => {
  capabilityOverrides = {};
  observations.length = 0;
  for (const m of [
    updateComputeVm,
    updateComputeVmProviderObservation,
    inspectProviderComputeVm,
    stopProviderComputeVm,
    listComputeVmProjectAccess,
  ]) {
    m.mockClear();
  }
  enqueueExpired.mockClear();
});

describe("stopBeforeDelete", () => {
  it("(control) GCP and Nebius stop the instance before deleting it", async () => {
    for (const provider of ["gcp", "nebius"]) {
      vmRow = gcpVm({ provider, desired_state: "deleted" });
      await expect(work("delete")).rejects.toThrow(STOP_REACHED);
    }
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(2);
  });

  it("a provider without stopBeforeDelete deletes without a stop", async () => {
    capabilityOverrides = { stopBeforeDelete: false };
    vmRow = gcpVm({ desired_state: "deleted" });
    await expect(work("delete")).rejects.toThrow(ACCESS_SYNC_REACHED);
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(updateComputeVm.mock.calls[0][1]).toEqual(
      expect.objectContaining({ state: "deleting" }),
    );
  });
});

describe("a stopped VM whose server failed (e.g. Hyperstack ERROR)", () => {
  const failed = {
    status: "error",
    instance: { instance_id: "1217933", status: "ERROR", metadata: {} },
  };

  it("is deleted by a stop when the VM's stops delete the server", async () => {
    vmRow = gcpVm({ provider: "hyperstack", zone: null });
    inspectProviderComputeVm.mockResolvedValue(failed);
    await expect(work("reconcile")).rejects.toThrow(STOP_REACHED);
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
  });

  it("(control) is left to the provider whose stops keep the server", async () => {
    vmRow = gcpVm();
    inspectProviderComputeVm.mockResolvedValue(failed);
    await expect(work("reconcile")).rejects.toThrow(ACCESS_SYNC_REACHED);
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
  });
});

describe("an incomplete provider stop", () => {
  it("is stopped again and the attempt counted", async () => {
    vmRow = gcpVm();
    inspectProviderComputeVm.mockResolvedValue(
      observedStopped({ provider_stop_incomplete: true }),
    );
    await expect(work("reconcile")).rejects.toThrow(STOP_REACHED);
    expect(observations).toContainEqual({ incomplete_stop_attempts: 1 });
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
  });

  it("is retried until the limit, then reported on the VM", async () => {
    vmRow = gcpVm({
      metadata: {
        provider_observation: {
          incomplete_stop_attempts: INCOMPLETE_STOP_RETRY_LIMIT - 1,
        },
      },
    });
    inspectProviderComputeVm.mockResolvedValue(
      observedStopped({ provider_stop_incomplete: true }),
    );
    await expect(work("reconcile")).rejects.toThrow(STOP_REACHED);
    expect(vmRow.metadata.provider_observation.incomplete_stop_attempts).toBe(
      INCOMPLETE_STOP_RETRY_LIMIT,
    );

    stopProviderComputeVm.mockClear();
    updateComputeVm.mockClear();
    vmRow = { ...vmRow, state: "stopped", error: null };
    await work("reconcile");
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(vmRow.state).toBe("stopped");
    expect(vmRow.error).toMatch(/may still be billed in full/);

    // later reconciles neither stop again nor rewrite the error
    updateComputeVm.mockClear();
    await work("reconcile");
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(updateComputeVm).not.toHaveBeenCalled();
  });

  it("(control) a completed stop resets the count and is left alone", async () => {
    vmRow = gcpVm({
      metadata: { provider_observation: { incomplete_stop_attempts: 2 } },
    });
    inspectProviderComputeVm.mockResolvedValue(observedStopped());
    // the stopped path continues into project access reconciliation
    await expect(work("reconcile")).rejects.toThrow(ACCESS_SYNC_REACHED);
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(observations).toContainEqual({ incomplete_stop_attempts: 0 });
  });

  it("clears the give-up error once the provider finishes the stop", async () => {
    vmRow = gcpVm({
      error: INCOMPLETE_STOP_ERROR,
      metadata: {
        provider_observation: {
          incomplete_stop_attempts: INCOMPLETE_STOP_RETRY_LIMIT,
        },
      },
    });
    inspectProviderComputeVm.mockResolvedValue(observedStopped());
    await expect(work("reconcile")).rejects.toThrow(ACCESS_SYNC_REACHED);
    expect(vmRow.error).toBeNull();
    expect(observations).toContainEqual({ incomplete_stop_attempts: 0 });
  });

  it("(control) leaves any other error on a stopped VM", async () => {
    vmRow = gcpVm({ error: "something else went wrong" });
    inspectProviderComputeVm.mockResolvedValue(observedStopped());
    await expect(work("reconcile")).rejects.toThrow(ACCESS_SYNC_REACHED);
    expect(vmRow.error).toBe("something else went wrong");
  });
});

// Stop first, never delete first (William, Dec 18 2026): a VM whose deletion
// deadline (lease) passed is stopped by the ordinary stop, never deleted.
describe("a VM past its deletion deadline", () => {
  const running = {
    status: "running",
    instance: { instance_id: "instance-1", status: "RUNNING", metadata: {} },
  };
  const expired = () =>
    gcpVm({
      state: "running",
      desired_state: "running",
      expires_at: new Date(Date.now() - 60_000),
    });

  it.each(["reconcile", "start"])(
    "%s: stopped (the ordinary stop), never deleting",
    async (action) => {
      vmRow = expired();
      inspectProviderComputeVm.mockResolvedValue(running);
      await expect(work(action)).rejects.toThrow(STOP_REACHED);
      expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
      // the locked step that records the stop, its reason and its work
      expect(enqueueExpired).toHaveBeenCalledWith(1, vmRow.id);
      for (const [, patch] of updateComputeVm.mock.calls as any[]) {
        expect(patch.desired_state).not.toBe("deleted");
        expect(patch.state).not.toBe("deleting");
      }
      expect(vmRow.desired_state).toBe("stopped");
      expect(vmRow.metadata.system_end.reason).toBe("lease_expired");
    },
  );

  it("an extension committed meanwhile wins: the start goes on, nothing is stopped", async () => {
    vmRow = expired();
    // (extended just before the locked step runs)
    enqueueExpired.mockImplementationOnce(async () => {
      vmRow = { ...vmRow, expires_at: new Date(Date.now() + 3_600_000) };
      return 0;
    });
    inspectProviderComputeVm.mockResolvedValue(running);
    await work("start").catch(() => undefined);
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(vmRow.desired_state).toBe("running");
  });

  it("(control) an explicit deletion still deletes", async () => {
    vmRow = gcpVm({
      desired_state: "deleted",
      expires_at: new Date(Date.now() - 60_000),
    });
    await expect(work("delete")).rejects.toThrow(STOP_REACHED);
    expect(updateComputeVm.mock.calls[0][1]).toEqual(
      expect.objectContaining({ state: "deleting" }),
    );
  });
});

// Stop first: delete work deletes only a VM meant to be deleted, and a
// deletion the system queued before the upgrade becomes a stop.
describe("delete work", () => {
  const deleteWork = (key: string) =>
    handleComputeWork({
      id: "work-2",
      resource_kind: "vm",
      resource_id: vmRow.id,
      action: "delete",
      idempotency_key: key,
    } as any);

  it("for a VM not meant to be deleted: ignored", async () => {
    vmRow = gcpVm({ state: "running", desired_state: "running" });
    await deleteWork("stale-delete");
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    for (const [, patch] of updateComputeVm.mock.calls as any[]) {
      expect(patch.state).not.toBe("deleting");
    }
  });

  afterEach(() => {
    legacyMarked = false;
  });

  it.each([
    ["delete", "expire:x"],
    ["delete", "billing-delete:x:y"],
    ["delete", "course-delete:x:e"],
    // an ordinary reconcile reaching it before the delete job
    ["reconcile", "reconcile-1"],
  ])(
    "a legacy system deletion reached by %s work (%s) becomes a stop: the VM is kept",
    async (action, key) => {
      legacyMarked = true;
      vmRow = gcpVm({ state: "deleting", desired_state: "deleted" });
      inspectProviderComputeVm.mockResolvedValue({
        status: "stopped",
        instance: {
          instance_id: "instance-1",
          status: "SHUTOFF",
          metadata: {},
        },
      });
      await handleComputeWork({
        id: "work-2",
        resource_kind: "vm",
        resource_id: vmRow.id,
        action,
        idempotency_key: key,
      } as any).catch(() => undefined);
      expect(vmRow.desired_state).toBe("stopped");
      for (const [, patch] of updateComputeVm.mock.calls as any[]) {
        expect(patch.state).not.toBe("deleting");
        expect(patch.deleted_at).toBeUndefined();
      }
    },
  );

  it.each([
    ["the owner", { delete_requested_by: "account" }],
    ["account deletion", { delete_requested_by: "account-delete" }],
    ["a cloud drive choice", { cloud_home_on_delete: "keep" }],
  ])(
    "deleted by %s after a legacy item was queued: still deleted",
    async (_who, metadata) => {
      legacyMarked = true;
      vmRow = gcpVm({ state: "deleting", desired_state: "deleted", metadata });
      inspectProviderComputeVm.mockResolvedValue({
        status: "stopped",
        instance: {
          instance_id: "instance-1",
          status: "SHUTOFF",
          metadata: {},
        },
      });
      await deleteWork("expire:x").catch(() => undefined);
      expect(vmRow.desired_state).toBe("deleted");
      // the removal went on
      expect(
        (updateComputeVm.mock.calls as any[]).some(
          ([, patch]) => patch.state === "deleting",
        ),
      ).toBe(true);
    },
  );
});
