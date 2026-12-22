/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A failed attempt counts only toward the start it belongs to: an owner's
// stop and new start that land after the attempt failed, and before its
// failure is recorded, never inherit it. A stop never writes stale state or
// metadata over an owner's new start made while it runs, and a give-up's
// event is recorded once however its last step is retried. Real work
// handler, real owner requests and real database writes; only the provider
// (and project access) is faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "./db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "./schema";
import { requestScheduledVmState } from "./scheduled-stop";
import type { ComputeVmRow, ComputeWorkRow } from "./types";
import {
  enforceComputeVmFunding,
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
  RetryableComputeWorkError,
} from "./worker";
import { enqueueComputeReconciliation } from "./db";
import {
  closeDedicatedHostPurchaseSessionForAccount,
  reconcileDedicatedHostPurchaseSessionForAccount,
  settleDedicatedHostStopForAccount,
} from "@cocalc/server/project-host/spend";
import {
  inspectProviderComputeVm,
  startProviderComputeVm,
  stopProviderComputeVm,
} from "./provider";

// runs once, just before the attempt's failure is recorded
let beforeFailureIsRecorded: (() => Promise<void>) | undefined;
// runs once, while a stop syncs the VM's project access
let duringProjectAccessSync: (() => Promise<void>) | undefined;
// the next write that clears the give-up's mark fails with this SQLSTATE
let markClearConflict: string | undefined;
// runs once, after the funding pass listed the VMs (its copies are stale)
let afterBillingList: (() => Promise<void>) | undefined;

const changes = (patch: any, row: any, key: string) =>
  patch?.metadata !== undefined &&
  JSON.stringify(patch.metadata[key]) !== JSON.stringify(row.metadata?.[key]);

jest.mock("./db", () => {
  const actual = jest.requireActual("./db");
  return {
    ...actual,
    listComputeVmsForBillingEnforcement: async () => {
      const rows = await actual.listComputeVmsForBillingEnforcement();
      const inject = afterBillingList;
      afterBillingList = undefined;
      await inject?.();
      return rows;
    },
    updateComputeVmIf: async (
      id: string,
      applies: (vm: any) => boolean,
      updates: (vm: any) => any,
    ) => {
      // (applies and updates have no effects but their result: probing them
      // on the row finds the write that records a failure)
      if (beforeFailureIsRecorded) {
        const row = await actual.getComputeVmById(id);
        if (applies(row) && changes(updates(row), row, "provision_failures")) {
          const inject = beforeFailureIsRecorded;
          beforeFailureIsRecorded = undefined;
          await inject();
        }
      }
      return await actual.updateComputeVmIf(id, applies, (row: any) => {
        const patch = updates(row);
        if (
          markClearConflict &&
          row.metadata?.provision_failures?.stop_requested &&
          patch.metadata &&
          !patch.metadata.provision_failures
        ) {
          const code = markClearConflict;
          markClearConflict = undefined;
          throw Object.assign(new Error(`lock conflict ${code}`), { code });
        }
        return patch;
      });
    },
  };
});
jest.mock("./project-access", () => ({
  ...jest.requireActual("./project-access"),
  listComputeVmProjectAccess: async () => {
    const inject = duringProjectAccessSync;
    duringProjectAccessSync = undefined;
    await inject?.();
    return [];
  },
}));
jest.mock("./provider", () => ({
  ...jest.requireActual("./provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: "missing",
    instance: undefined,
  })),
  ensureProviderComputePublicAddress: jest.fn(async () => ({
    id: "addr-1",
    ip: "192.0.2.9",
  })),
  createProviderComputeVm: jest.fn(async () => {
    throw new Error("provider exploded");
  }),
  stopProviderComputeVm: jest.fn(async () => {}),
  deleteProviderComputeVm: jest.fn(async () => {}),
  detachNebiusComputeVmForIntentionalStop: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
  // a start of the stopped instance
  setProviderComputeMachineType: jest.fn(async () => {}),
  ensureProviderComputePublicAddressAttached: jest.fn(async () => {}),
  startProviderComputeVm: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: jest.fn(async () => {}),
}));
// runs once, while funding enforcement reads the owner's policy snapshot
let duringFundingSnapshot: (() => Promise<void>) | undefined;
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  getDedicatedHostPolicySnapshotForAccount: async () => {
    const inject = duringFundingSnapshot;
    duringFundingSnapshot = undefined;
    await inject?.();
    return {};
  },
  applyDedicatedHostFundingModeOverride: (snapshot: any) => snapshot,
  selectDedicatedHostFundingLane: () => "prepaid",
}));
// the funding decision: by default the account is at risk (marked, nothing
// stopped); a test may make it drain (stop, then delete after the grace)
const AT_RISK = {
  action: "mark_at_risk",
  state: "at_risk",
  reason_code: "test",
  reason: "low balance",
};
let fundingDecision: Record<string, unknown> = AT_RISK;
jest.mock("@cocalc/server/project-host/spend-enforcement", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend-enforcement"),
  evaluateDedicatedHostBillingEnforcement: () => fundingDecision,
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
  settleDedicatedHostStopForAccount: jest.fn(async () => ({
    outcome: "applied",
  })),
  closeDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
}));

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  beforeFailureIsRecorded = undefined;
  duringProjectAccessSync = undefined;
  duringFundingSnapshot = undefined;
  afterBillingList = undefined;
  fundingDecision = AT_RISK;
  markClearConflict = undefined;
  jest.mocked(inspectProviderComputeVm).mockResolvedValue({
    status: "missing",
    instance: undefined,
  } as any);
  jest.mocked(stopProviderComputeVm).mockImplementation(async () => {});
  jest.mocked(startProviderComputeVm).mockImplementation(async () => {});
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});

// A GCP VM being brought up, one failure short of the limit.
async function failingVm(overrides: Record<string, any> = {}) {
  const vm = await insertVm();
  if (Object.keys(overrides).length) {
    const sets = Object.keys(overrides).map((k, i) => `${k}=$${i + 2}`);
    await getPool().query(
      `UPDATE compute_vms SET ${sets.join(", ")} WHERE id=$1`,
      [vm.id, ...Object.values(overrides)],
    );
  }
  return (await getComputeVmById(vm.id))!;
}

async function insertVm(): Promise<ComputeVmRow> {
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_after_minutes,stop_generation,metadata)
     VALUES ($1::uuid,$2,$3,'race-test',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','race-test-instance','on_demand','on_demand',1,'failed','running',NULL,1,$4) RETURNING *`,
    [
      randomUUID(),
      randomUUID(),
      getConfiguredBayId(),
      {
        billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT - 1,
          last_at: new Date(Date.now() - 3_600_000).toISOString(),
          last_error: "Error: provider exploded",
        },
      },
    ],
  );
  return rows[0];
}

const work = (vm: ComputeVmRow, action: string) =>
  handleComputeWork({
    id: randomUUID(),
    resource_kind: "vm",
    resource_id: vm.id,
    action,
    idempotency_key: `${action}-${randomUUID()}`,
  } as ComputeWorkRow);

async function ownerRequests(id: string, desired: "running" | "stopped") {
  await requestScheduledVmState({
    vm: (await getComputeVmById(id))!,
    desired_state: desired,
    actor_kind: "human",
    idempotency_key: randomUUID(),
  });
}

postgresIt(
  "an owner's stop and new start before the failure is recorded do not inherit it",
  async () => {
    const vm = await failingVm();
    // the attempt fails (its last allowed one, judged from the count it
    // read); the owner stops and starts again before it is recorded
    beforeFailureIsRecorded = async () => {
      await ownerRequests(vm.id, "stopped");
      await ownerRequests(vm.id, "running");
    };
    await expect(work(vm, "provision")).rejects.toThrow("provider exploded");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({
      desired_state: "running",
      stop_generation: 3,
      error: null,
    });
    expect(after.metadata?.provision_failures).toBeUndefined();
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
  },
);

postgresIt(
  "(control) without an owner request, the same failure gives up",
  async () => {
    const vm = await failingVm();
    await work(vm, "provision");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({
      desired_state: "stopped",
      state: "stopped",
      stop_generation: 1,
      error: `could not start after ${PROVISION_FAILURE_LIMIT} attempts: Error: provider exploded`,
    });
    expect(after.metadata?.provision_failures).toBeUndefined();
  },
);

// the instance a stop finds running
const runningInstance = () =>
  jest.mocked(inspectProviderComputeVm).mockResolvedValue({
    status: "running",
    instance: { instance_id: "race-test-instance", status: "running" },
  } as any);

async function queuedWork(id: string) {
  const { rows } = await getPool().query(
    "SELECT action FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
    [id],
  );
  return rows.map(({ action }) => action);
}

describe("an owner's new start during a stop's project-access sync", () => {
  postgresIt(
    "a normal stop (no failures) keeps the new start: its mark, its state, its work",
    async () => {
      const ready = await failingVm({
        state: "ready",
        ready_at: new Date(Date.now() - 3_600_000),
        metadata: {
          billing: { stopped_rate: rate, running_rates: { on_demand: rate } },
        },
      });
      await ownerRequests(ready.id, "stopped");
      runningInstance();
      duringProjectAccessSync = () => ownerRequests(ready.id, "running");
      await work(ready, "reconcile");
      expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
      const after = (await getComputeVmById(ready.id))!;
      expect(after).toMatchObject({
        desired_state: "running",
        state: "starting",
        stop_generation: 3,
        error: null,
      });
      expect(after.metadata?.start_awaiting_ready).toBe(true);
      expect(await queuedWork(ready.id)).toContain("start");
    },
  );

  postgresIt(
    "a give-up's stop does not put its failures back on the new start",
    async () => {
      const vm = await failingVm();
      // the instance runs, but without an address it is never ready
      runningInstance();
      duringProjectAccessSync = () => ownerRequests(vm.id, "running");
      await work(vm, "reconcile");
      expect(stopProviderComputeVm).toHaveBeenCalledTimes(1);
      const after = (await getComputeVmById(vm.id))!;
      expect(after).toMatchObject({
        desired_state: "running",
        state: "starting",
        stop_generation: 2,
        error: null,
      });
      expect(after.metadata?.provision_failures).toBeUndefined();
      expect(after.metadata?.start_awaiting_ready).toBe(true);
      expect(await queuedWork(vm.id)).toContain("start");
    },
  );
});

postgresIt(
  "a give-up's event is recorded once when clearing its mark is retried",
  async () => {
    const vm = await failingVm();
    markClearConflict = "40001";
    await expect(work(vm, "provision")).rejects.toThrow("lock conflict 40001");
    const marked = (await getComputeVmById(vm.id))!;
    expect(marked.metadata?.provision_failures?.stop_requested).toBe(true);
    await work(marked, "reconcile");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({ desired_state: "stopped", state: "stopped" });
    expect(after.metadata?.provision_failures).toBeUndefined();
    const { rows } = await getPool().query(
      "SELECT idempotency_key FROM compute_resource_events WHERE resource_id=$1 AND action='provision_failed'",
      [vm.id],
    );
    expect(rows).toHaveLength(1);
  },
);

postgresIt(
  "funding enforcement does not put back a copy read before a give-up",
  async () => {
    const vm = await failingVm();
    // while enforcement reads the snapshot (from the count-2 row), the last
    // attempt fails and gives up, and its stopped billing fails once
    duringFundingSnapshot = async () => {
      jest
        .mocked(settleDedicatedHostStopForAccount)
        .mockRejectedValueOnce(new Error("purchases unavailable"));
      await expect(work(vm, "provision")).rejects.toThrow(
        "purchases unavailable",
      );
    };
    await enforceComputeVmFunding();
    const marked = (await getComputeVmById(vm.id))!;
    expect(marked.metadata?.billing?.enforcement?.state).toBe("at_risk");
    expect(marked.metadata?.provision_failures).toMatchObject({
      count: PROVISION_FAILURE_LIMIT,
      stop_requested: true,
    });
    expect(marked.metadata?.provision_failures?.stopped_at).toBeTruthy();
    expect(marked.desired_state).toBe("stopped");
    // so the next reconcile finishes the give-up and bills it as stopped
    jest.mocked(reconcileDedicatedHostPurchaseSessionForAccount).mockClear();
    jest.mocked(settleDedicatedHostStopForAccount).mockClear();
    await work(marked, "reconcile");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({
      state: "stopped",
      billing_state: "stopped",
    });
    expect(after.metadata?.provision_failures).toBeUndefined();
    expect(
      jest.mocked(reconcileDedicatedHostPurchaseSessionForAccount),
    ).not.toHaveBeenCalled();
    expect(
      jest
        .mocked(settleDedicatedHostStopForAccount)
        .mock.calls.map(([opts]: any) => new Date(opts.at).toISOString()),
    ).toEqual([marked.metadata?.provision_failures?.stopped_at]);
  },
);

describe("a give-up's stop whose stopped billing failed (the stop still owed)", () => {
  // an accepted create never ready, given up: the provider stops it at T0,
  // and the first try to bill it as stopped fails
  async function owedStop() {
    const vm = await failingVm();
    runningInstance();
    jest.mocked(stopProviderComputeVm).mockImplementation(async () => {
      jest.mocked(inspectProviderComputeVm).mockResolvedValue({
        status: "stopped",
        instance: { instance_id: "race-test-instance", status: "stopped" },
      } as any);
    });
    jest
      .mocked(settleDedicatedHostStopForAccount)
      .mockRejectedValueOnce(new Error("purchases unavailable"));
    await expect(work(vm, "reconcile")).rejects.toThrow(
      "purchases unavailable",
    );
    // the work runner records the failed work on the VM
    await getPool().query(
      "UPDATE compute_vms SET state='failed', error='purchases unavailable' WHERE id=$1",
      [vm.id],
    );
    const owed = (await getComputeVmById(vm.id))!.metadata
      ?.pending_stop_settlement;
    expect(owed?.at).toBeTruthy();
    return { vm, at: owed.at as string };
  }
  const settledAt = () =>
    jest
      .mocked(settleDedicatedHostStopForAccount)
      .mock.calls.map(([opts]: any) => new Date(opts.at).toISOString());
  const order = (mock: jest.Mock, i = 0) => mock.mock.invocationCallOrder[i];

  postgresIt(
    "an owner start before the retry: billed stopped from T0 first, then running from the actual start",
    async () => {
      const { vm, at } = await owedStop();
      await ownerRequests(vm.id, "running");
      // the new start keeps the stop owed
      expect(
        (await getComputeVmById(vm.id))!.metadata?.pending_stop_settlement?.at,
      ).toBe(at);
      jest.mocked(startProviderComputeVm).mockImplementation(async () => {
        runningInstance();
      });
      jest.mocked(reconcileDedicatedHostPurchaseSessionForAccount).mockClear();
      await work(vm, "reconcile"); // the provider has it stopped: a start
      await expect(work(vm, "start")).rejects.toThrow("public IPv4");
      expect(settledAt()).toEqual([at, at]); // the failed try, then this one
      const running = jest.mocked(
        reconcileDedicatedHostPurchaseSessionForAccount,
      );
      expect(running.mock.calls.map(([o]: any) => o.billing_state)).toEqual([
        "running",
      ]);
      // stopped from T0 before the running purchase, which is from the start
      expect(
        order(jest.mocked(settleDedicatedHostStopForAccount) as any, 1),
      ).toBeLessThan(order(running as any));
      expect(order(running as any)).toBeGreaterThan(
        order(jest.mocked(startProviderComputeVm) as any),
      );
      expect(
        (await getComputeVmById(vm.id))!.metadata?.pending_stop_settlement,
      ).toBeUndefined();
    },
  );

  postgresIt(
    "an owner delete before the retry: billed stopped from T0 before the session closes",
    async () => {
      const { vm, at } = await owedStop();
      await getPool().query(
        "UPDATE compute_vms SET desired_state='deleted', state='deleting' WHERE id=$1",
        [vm.id],
      );
      await work(vm, "delete");
      expect(settledAt()).toEqual([at, at]);
      const close = jest.mocked(closeDedicatedHostPurchaseSessionForAccount);
      expect(close).toHaveBeenCalled();
      expect(
        order(jest.mocked(settleDedicatedHostStopForAccount) as any, 1),
      ).toBeLessThan(order(close as any, close.mock.calls.length - 1));
      expect(
        jest.mocked(reconcileDedicatedHostPurchaseSessionForAccount),
      ).not.toHaveBeenCalled();
    },
  );
});

describe("billing failures in a removal or a funding change", () => {
  const tick = () => new Promise((r) => setTimeout(r, 25));

  postgresIt(
    "a removal after a failed settle and a failed close stays retryable, and closes at the first deletion's time",
    async () => {
      const vm = await failingVm();
      // a give-up whose stopped billing failed: the stop is still owed
      jest
        .mocked(settleDedicatedHostStopForAccount)
        .mockRejectedValueOnce(new Error("purchases unavailable"));
      await expect(work(vm, "provision")).rejects.toThrow();
      const at = (await getComputeVmById(vm.id))!.metadata
        ?.pending_stop_settlement?.at;
      expect(at).toBeTruthy();
      await getPool().query(
        "UPDATE compute_vms SET desired_state='deleted', state='deleting' WHERE id=$1",
        [vm.id],
      );
      const close = jest.mocked(closeDedicatedHostPurchaseSessionForAccount);
      // the settle fails
      jest
        .mocked(settleDedicatedHostStopForAccount)
        .mockRejectedValueOnce(new Error("purchases unavailable"));
      await expect(work(vm, "delete")).rejects.toBeInstanceOf(
        RetryableComputeWorkError,
      );
      const cutoff = (await getComputeVmById(vm.id))!.metadata
        ?.delete_billing_cutoff;
      expect(cutoff).toBeTruthy();
      await tick();
      // then the close fails
      close.mockRejectedValueOnce(new Error("purchases unavailable"));
      await expect(work(vm, "delete")).rejects.toBeInstanceOf(
        RetryableComputeWorkError,
      );
      const still = (await getComputeVmById(vm.id))!;
      expect(still).toMatchObject({ state: "deleting", deleted_at: null });
      // still selected for another try
      await getPool().query("DELETE FROM compute_resource_work");
      await enqueueComputeReconciliation();
      expect(await queuedWork(vm.id)).toContain("reconcile");
      await tick();
      close.mockClear();
      await work(still, "delete");
      const after = (await getComputeVmById(vm.id))!;
      expect(after.state).toBe("deleted");
      expect(after.deleted_at!.toISOString()).toBe(cutoff);
      expect(
        close.mock.calls.map(([o]: any) => new Date(o.ended_at).toISOString()),
      ).toEqual([cutoff]);
      expect(
        jest
          .mocked(settleDedicatedHostStopForAccount)
          .mock.calls.map(([o]: any) => new Date(o.at).toISOString()),
      ).toEqual([at, at, at]); // failed, failed, then settled once
    },
  );

  postgresIt(
    "a funding change whose billing fails is retryable, not a failed work",
    async () => {
      const vm = await failingVm({
        state: "stopped",
        desired_state: "stopped",
        metadata: {
          billing: {
            funding_mode: "account-prepaid",
            pending_funding_mode: "account-postpaid",
            stopped_rate: rate,
            running_rates: { on_demand: rate },
          },
        },
      });
      const close = jest.mocked(closeDedicatedHostPurchaseSessionForAccount);
      close.mockRejectedValueOnce(new Error("purchases unavailable"));
      const transition = () =>
        handleComputeWork({
          id: randomUUID(),
          resource_kind: "vm",
          resource_id: vm.id,
          action: "funding_transition",
          idempotency_key: randomUUID(),
          payload: { funding_mode: "account-postpaid" },
        } as ComputeWorkRow);
      await expect(transition()).rejects.toBeInstanceOf(
        RetryableComputeWorkError,
      );
      expect((await getComputeVmById(vm.id))!.funding_mode).toBe(
        "account-prepaid",
      );
      // the change itself is made; then billing in the new mode fails
      jest
        .mocked(reconcileDedicatedHostPurchaseSessionForAccount)
        .mockRejectedValueOnce(new Error("purchases unavailable"));
      await expect(transition()).rejects.toBeInstanceOf(
        RetryableComputeWorkError,
      );
      expect((await getComputeVmById(vm.id))!.funding_mode).toBe(
        "account-postpaid",
      );
      await transition();
      expect((await getComputeVmById(vm.id))!.billing_state).toBe("stopped");
    },
  );
});

postgresIt(
  "the site-funded sweep never closes the customer purchase of a funding change made since it listed the VM",
  async () => {
    const vm = await failingVm({
      state: "stopped",
      desired_state: "stopped",
      funding_mode: "site-funded",
      billing_state: "site-funded-stopped",
      billing_updated_at: new Date(Date.now() - 3_600_000),
      metadata: {
        billing: {
          funding_mode: "site-funded",
          stopped_rate: rate,
          running_rates: { on_demand: rate },
        },
      },
    });
    const close = jest.mocked(closeDedicatedHostPurchaseSessionForAccount);
    const customer = jest.mocked(
      reconcileDedicatedHostPurchaseSessionForAccount,
    );
    // after the pass listed it (site-funded), the owner's change to a
    // customer lane runs: it opens a customer purchase
    afterBillingList = async () => {
      await handleComputeWork({
        id: randomUUID(),
        resource_kind: "vm",
        resource_id: vm.id,
        action: "funding_transition",
        idempotency_key: randomUUID(),
        payload: { funding_mode: "account-prepaid" },
      } as ComputeWorkRow);
    };
    await enforceComputeVmFunding().catch(() => undefined);
    expect(customer).toHaveBeenCalledTimes(1);
    // nothing closed after the customer purchase opened
    const opened = customer.mock.invocationCallOrder[0];
    expect(
      close.mock.invocationCallOrder.filter((order) => order > opened),
    ).toEqual([]);
    expect(await getComputeVmById(vm.id)).toMatchObject({
      funding_mode: "account-prepaid",
      billing_state: "stopped",
    });
  },
);

describe("a billing-triggered deletion while a stop is not yet billed as stopped", () => {
  const DRAIN = {
    action: "request_drain",
    state: "draining",
    reason_code: "test",
    reason: "no balance",
  };
  // a stopped VM past its deletion grace, and another VM of the same owner
  // whose stop is still owed
  async function dueForDeletion() {
    const due = await failingVm({
      state: "stopped",
      desired_state: "stopped",
      metadata: {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate },
          enforcement: {
            state: "stopped_billing_blocked",
            deprovision_after: new Date(Date.now() - 60_000).toISOString(),
          },
        },
      },
    });
    const other = await failingVm({
      owner_account_id: due.owner_account_id,
      state: "stopped",
      desired_state: "stopped",
      metadata: {
        billing: { stopped_rate: rate },
        pending_stop_settlement: {
          stop_id: randomUUID(),
          at: new Date(Date.now() - 3_600_000).toISOString(),
        },
      },
    });
    return { due, other };
  }

  postgresIt("is deferred when decided", async () => {
    const { due } = await dueForDeletion();
    fundingDecision = DRAIN;
    await enforceComputeVmFunding();
    expect(await getComputeVmById(due.id)).toMatchObject({
      desired_state: "stopped",
      deleted_at: null,
    });
    expect(await queuedWork(due.id)).not.toContain("delete");
  });

  postgresIt(
    "is deferred when it runs, even if decided before the stop was owed",
    async () => {
      const { due } = await dueForDeletion();
      await getPool().query(
        `UPDATE compute_vms SET desired_state='deleted', state='deleting',
           metadata=jsonb_set(metadata,'{billing,enforcement,state}','"deprovision_pending"')
         WHERE id=$1`,
        [due.id],
      );
      await expect(work(due, "delete")).rejects.toBeInstanceOf(
        RetryableComputeWorkError,
      );
      expect((await getComputeVmById(due.id))!.deleted_at).toBeNull();
      expect(
        jest.mocked(closeDedicatedHostPurchaseSessionForAccount),
      ).not.toHaveBeenCalled();
    },
  );

  postgresIt("(control) proceeds when no stop is owed", async () => {
    const { due, other } = await dueForDeletion();
    await getPool().query(
      "UPDATE compute_vms SET metadata=metadata - 'pending_stop_settlement' WHERE id=$1",
      [other.id],
    );
    fundingDecision = DRAIN;
    await enforceComputeVmFunding();
    expect((await getComputeVmById(due.id))!.desired_state).toBe("deleted");
    expect(await queuedWork(due.id)).toContain("delete");
  });
});
