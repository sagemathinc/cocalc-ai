/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Stop first, never delete first (William, Dec 18 2026): a VM whose personal
// funding ran out is stopped (the ordinary stop, with a final save) and kept;
// it is never deprovisioned by the funding sweep (Phase 1 deletes nothing
// automatically; Phase 2's cushion rule decides deletion at $0).

let rows: any[] = [];
const updates: any[] = [];
const work: any[] = [];

jest.mock("./db", () => ({
  ...jest.requireActual("./db"),
  listComputeVmsForBillingEnforcement: async () => rows,
  updateComputeVm: async (id: string, patch: any) => {
    updates.push({ id, patch });
    return { ...rows.find((r) => r.id === id), ...patch };
  },
  enqueueComputeWork: async (w: any) => {
    work.push(w);
  },
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  getDedicatedHostPolicySnapshotForAccount: async () => ({}),
  applyDedicatedHostFundingModeOverride: (s: any) => s,
  selectDedicatedHostFundingLane: () => "prepaid",
}));
jest.mock("@cocalc/server/project-host/spend-enforcement", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend-enforcement"),
  evaluateDedicatedHostBillingEnforcement: () => ({
    action: "drain",
    state: "draining",
    reason: "insufficient_funds",
  }),
}));

import { enforceComputeVmFunding } from "./worker";

function unpaidVm(overrides: any = {}) {
  return {
    id: "vm-unpaid",
    owner_account_id: "owner-1",
    funding_mode: "account-prepaid",
    state: "running",
    desired_state: "running",
    effective_pricing_model: "on_demand",
    instance_generation: 1,
    stop_generation: 0,
    metadata: {
      billing: {
        running_rates: { on_demand: { hourly_cost_usd: "1.00" } },
        stopped_rate: { hourly_cost_usd: "0.01" },
      },
    },
    ...overrides,
  };
}

beforeEach(() => {
  updates.length = 0;
  work.length = 0;
});

it("a running unpaid VM is stopped, with a stop the owner is told about", async () => {
  rows = [unpaidVm()];
  await enforceComputeVmFunding();
  expect(updates).toHaveLength(1);
  expect(updates[0].patch).toMatchObject({
    desired_state: "stopped",
    state: "stopping",
  });
  expect(work).toEqual([
    expect.objectContaining({
      action: "stop",
      idempotency_key: expect.stringMatching(/^billing-stop:vm-unpaid:/),
    }),
  ]);
});

it("a stopped unpaid VM long past the old 72 h grace is kept: never deleted", async () => {
  const long = new Date(Date.now() - 30 * 86_400_000).toISOString();
  rows = [
    unpaidVm({
      state: "stopped",
      desired_state: "stopped",
      metadata: {
        billing: {
          running_rates: { on_demand: { hourly_cost_usd: "1.00" } },
          stopped_rate: { hourly_cost_usd: "0.01" },
          enforcement: {
            state: "stopped_billing_blocked",
            first_detected_at: long,
            stopped_at: long,
            deprovision_after: long,
          },
        },
      },
    }),
  ];
  await enforceComputeVmFunding();
  for (const { patch } of updates) {
    expect(patch.desired_state).not.toBe("deleted");
    expect(patch.state).not.toBe("deleting");
  }
  expect(work.filter((w) => w.action === "delete")).toEqual([]);
});
