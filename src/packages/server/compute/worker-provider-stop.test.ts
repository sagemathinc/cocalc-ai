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
// any query a mock below misses fails, instead of reaching real SQL
jest.mock("@cocalc/database/pool", () =>
  require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
);
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: (...a: any[]) => (updateComputeVm as any)(...a),
  updateComputeVmProviderObservation: (...a: any[]) =>
    (updateComputeVmProviderObservation as any)(...a),
  // (the locked writes, e.g. recording that an instance exists)
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    vmRow = { ...vmRow, ...updates(vmRow) };
    return { vm: vmRow, applied: true };
  },
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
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

const work = (action: string) => {
  // (written before a delete is queued)
  if (action === "delete") vmRow = { ...vmRow, desired_state: "deleted" };
  return handleComputeWork({
    id: "work-1",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action,
    idempotency_key: `${action}-1`,
  } as any);
};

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
    expect(vmRow.state).toBe("deleting");
  });
});

describe("an incomplete provider stop", () => {
  it("is stopped again and the attempt counted", async () => {
    vmRow = gcpVm();
    inspectProviderComputeVm.mockResolvedValue(
      observedStopped({ provider_stop_incomplete: true }),
    );
    await expect(work("reconcile")).rejects.toThrow(STOP_REACHED);
    expect(vmRow.metadata.provider_observation.incomplete_stop_attempts).toBe(
      1,
    );
    expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
    // (an ordinary stop never deletes, also not an instance in error)
    expect(stopProviderComputeVm.mock.calls[0]).toHaveLength(1);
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
    expect(vmRow.error).toMatch(/has not confirmed that this VM stopped/);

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
