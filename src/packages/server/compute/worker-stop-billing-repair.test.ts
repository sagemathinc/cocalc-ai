/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// An ordinary stop records its billing obligation (the pending stop
// settlement, T0 = when the provider confirmed the stop). If billing it as
// stopped fails, the VM is stopped but still billed as running: reconcile
// settles it, billed as stopped from T0, however late. Runs the real work
// handler against a small fake provider.

import type { ComputeVmRow } from "./types";

let vmRow: any;
// the instance: running, stopped (a stop that keeps it), or gone
let instance: "running" | "stopped" | undefined;
let stoppedBillingError: Error | undefined;
const billingCalls: { billing_state: string; started_at: Date }[] = [];
const alerts: any[] = [];

jest.mock("@cocalc/database/pool", () =>
  require("@cocalc/server/test/unmocked-sql").unmockedSqlPoolModule(),
);
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: async (alert: any) => {
    alerts.push(alert);
  },
}));
jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  getComputeVmById: async () => vmRow,
  updateComputeVm: async (_id: string, patch: any) => {
    vmRow = { ...vmRow, ...patch };
    return vmRow;
  },
  updateComputeVmIf: async (
    _id: string,
    applies: (vm: any) => boolean,
    updates: (vm: any) => any,
  ) => {
    if (!applies(vmRow)) return { vm: vmRow, applied: false };
    vmRow = { ...vmRow, ...updates(vmRow) };
    return { vm: vmRow, applied: true };
  },
  updateComputeVmProviderObservation: async () => vmRow,
  updateComputeInstance: async () => undefined,
  appendComputeEvent: async () => undefined,
  enqueueComputeWork: async () => undefined,
}));
jest.mock("./contract", () => ({
  ...jest.requireActual("./contract"),
  isComputeVmV2: () => true,
}));
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("../cloud/dns", () => ({
  ...jest.requireActual("../cloud/dns"),
  deleteHostDns: async () => undefined,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: async (opts: any) => {
    if (opts.billing_state === "stopped" && stoppedBillingError) {
      const err = stoppedBillingError;
      stoppedBillingError = undefined;
      throw err;
    }
    billingCalls.push({
      billing_state: opts.billing_state,
      started_at: opts.started_at,
    });
  },
  // the home bay settling a stop: billed as stopped from its time
  settleDedicatedHostStopForAccount: async (opts: any) => {
    if (stoppedBillingError) {
      const err = stoppedBillingError;
      stoppedBillingError = undefined;
      throw err;
    }
    billingCalls.push({
      billing_state: "stopped",
      started_at: new Date(opts.at),
    });
    return { outcome: "applied" };
  },
}));
jest.mock("./provider", () => {
  const { getManagedComputeProviderCapabilities } = jest.requireActual(
    "@cocalc/util/compute-vm-providers",
  );
  return {
    ...jest.requireActual("./provider"),
    inspectProviderComputeVm: async () =>
      instance
        ? {
            status: instance,
            instance: { instance_id: "box-instance", status: instance },
          }
        : { status: "missing", instance: undefined },
    // a stop keeps the instance (stopped) or deletes it, per the provider
    stopProviderComputeVm: async (vm: ComputeVmRow) => {
      if (!instance) return;
      instance = getManagedComputeProviderCapabilities(vm.provider)
        .stopKeepsInstance
        ? "stopped"
        : undefined;
    },
    detachNebiusComputeVmForIntentionalStop: async () => undefined,
    releaseProviderComputePublicAddress: async () => undefined,
  };
});

import { handleComputeWork } from "./worker";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-12T00:00:00Z");
const rate = {
  hourly_cost_usd: "0.010000",
  pricing_snapshot: { version: 1, components: [] },
};

// A VM that was ready and billed as running, which its owner just stopped.
function stoppedByOwner(provider: "gcp" | "nebius", overrides: any = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "box",
    owner_account_id: "22222222-2222-4222-8222-222222222222",
    provider,
    region: provider === "gcp" ? "us-west1" : "eu-north1",
    zone: provider === "gcp" ? "us-west1-a" : null,
    machine_type: "m",
    provider_instance_id: "box-instance",
    state: "stopping",
    desired_state: "stopped",
    stop_generation: 2,
    desired_pricing_model: "on_demand",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    bootstrap_revision: 1,
    ready_at: new Date(T0 - 2 * HOUR),
    stopped_at: null,
    ssh_user: "user",
    public_ip: null,
    funding_mode: "account-prepaid",
    billing_state: "running",
    updated_at: new Date(T0),
    ...overrides,
    metadata: {
      billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
      ...(overrides.metadata ?? {}),
    },
  };
}

const work = (action: string, at: number) => {
  jest.setSystemTime(at);
  return handleComputeWork({
    id: "w",
    resource_kind: "vm",
    resource_id: vmRow.id,
    action,
    idempotency_key: `${action}-${at}`,
  } as any);
};
const stoppedBilling = () =>
  billingCalls.filter((c) => c.billing_state === "stopped");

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
  instance = "running";
  stoppedBillingError = undefined;
  billingCalls.length = 0;
  alerts.length = 0;
});
afterEach(() => jest.useRealTimers());

describe.each(["gcp", "nebius"] as const)(
  "%s: an ordinary stop whose stopped billing failed",
  (provider) => {
    it.each(["stop", "reconcile"])(
      "(stopped by %s work) is billed as stopped from the stop, by a reconcile an hour later",
      async (action) => {
        vmRow = stoppedByOwner(provider);
        stoppedBillingError = new Error("purchases unavailable");
        // the provider confirms the stop at T0
        await expect(work(action, T0)).rejects.toThrow("purchases unavailable");
        expect(vmRow).toMatchObject({
          state: "stopped",
          billing_state: "running",
        });
        expect(stoppedBilling()).toEqual([]);
        for (let i = 1; i <= 3; i += 1) {
          await work("reconcile", T0 + i * HOUR);
        }
        expect(stoppedBilling()).toEqual([
          { billing_state: "stopped", started_at: new Date(T0) },
        ]);
        expect(vmRow).toMatchObject({
          desired_state: "stopped",
          state: "stopped",
          billing_state: "stopped",
        });
      },
    );

    it("(control) a stopped VM billed as stopped is not billed again", async () => {
      vmRow = stoppedByOwner(provider);
      await work("reconcile", T0);
      expect(stoppedBilling()).toEqual([
        { billing_state: "stopped", started_at: new Date(T0) },
      ]);
      for (let i = 1; i <= 3; i += 1) {
        await work("reconcile", T0 + i * HOUR);
      }
      expect(stoppedBilling()).toHaveLength(1);
      expect(vmRow.billing_state).toBe("stopped");
    });

    it("(control) a course-funded VM is not billed here, stopped or repaired", async () => {
      vmRow = stoppedByOwner(provider, {
        metadata: { billing: { course_funding: { funding_epoch: "e1" } } },
      });
      await work("reconcile", T0);
      for (let i = 1; i <= 3; i += 1) {
        await work("reconcile", T0 + i * HOUR);
      }
      expect(billingCalls).toEqual([]);
      expect(vmRow).toMatchObject({
        state: "stopped",
        billing_state: "running",
      });
      expect(vmRow.metadata.pending_stop_settlement).toBeUndefined();
    });
  },
);

it("a retried stop keeps the first stop's T0 (the obligation is never overwritten)", async () => {
  vmRow = stoppedByOwner("gcp");
  stoppedBillingError = new Error("purchases unavailable");
  await expect(work("stop", T0)).rejects.toThrow("purchases unavailable");
  const owed = vmRow.metadata.pending_stop_settlement;
  expect(owed).toMatchObject({
    at: new Date(T0).toISOString(),
    reason: "stop",
  });
  // the stop work again, an hour later: the provider stop is confirmed again
  await work("stop", T0 + HOUR);
  expect(stoppedBilling()).toEqual([
    { billing_state: "stopped", started_at: new Date(T0) },
  ]);
  expect(vmRow.metadata.pending_stop_settlement).toBeUndefined();
});

it("is billed from the stop, not from a stopped_at older than this run (a restart never ready)", async () => {
  vmRow = stoppedByOwner("gcp", { stopped_at: new Date(T0 - 3 * HOUR) });
  stoppedBillingError = new Error("purchases unavailable");
  await expect(work("reconcile", T0)).rejects.toThrow("purchases unavailable");
  await work("reconcile", T0 + HOUR);
  expect(stoppedBilling()).toEqual([
    { billing_state: "stopped", started_at: new Date(T0) },
  ]);
});
