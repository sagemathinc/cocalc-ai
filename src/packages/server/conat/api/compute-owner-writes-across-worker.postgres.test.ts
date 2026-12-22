/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// An owner's funding change is authorized (awaited) after it reads the VM
// and before it writes. The worker's writes made meanwhile are kept: the
// readiness of a new start (which clears the start's mark, so a ready
// session is never stopped automatically) and the mark of a stop after
// provision failures. Real owner API, real work handler, real owner start
// and real database writes; only the provider, the owner's fresh-auth
// check, admission and the purchase ledger are faked.

import { randomUUID } from "node:crypto";
import { after, before, getPool } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "@cocalc/server/compute/db";
import {
  ensureComputeScheduledStopSchema,
  ensureComputeWorkQueueSchema,
} from "@cocalc/server/compute/schema";
import { requestScheduledVmState } from "@cocalc/server/compute/scheduled-stop";
import type {
  ComputeVmRow,
  ComputeWorkRow,
} from "@cocalc/server/compute/types";
import {
  DeferredComputeWorkError,
  handleComputeWork,
  PROVISION_FAILURE_LIMIT,
} from "@cocalc/server/compute/worker";
import { stopProviderComputeVm } from "@cocalc/server/compute/provider";
import { reconcileDedicatedHostPurchaseSessionForAccount } from "@cocalc/server/project-host/spend";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { setVmFundingMode } from "./compute";

// runs once, while the owner's request is being authorized
let duringAuthorization: (() => Promise<void>) | undefined;
// the provider's instance and the address it reports
let instance: "running" | "stopped" = "running";
let observedIp: string | undefined;

jest.mock("@cocalc/server/compute/owner-resource-mutation", () => ({
  ...jest.requireActual("@cocalc/server/compute/owner-resource-mutation"),
  routeComputeOwnerMutation: async () => undefined,
  requireComputeOwnerFreshAuth: async () => {
    const inject = duringAuthorization;
    duringAuthorization = undefined;
    await inject?.();
  },
}));
jest.mock("@cocalc/server/project-host/admission", () => ({
  ...jest.requireActual("@cocalc/server/project-host/admission"),
  assertDedicatedHostAdmissionForAccount: async () => undefined,
}));
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async () => false,
}));
jest.mock("@cocalc/server/compute/project-access", () => ({
  ...jest.requireActual("@cocalc/server/compute/project-access"),
  listComputeVmProjectAccess: async () => [],
}));
jest.mock("@cocalc/server/compute/provider", () => ({
  ...jest.requireActual("@cocalc/server/compute/provider"),
  inspectProviderComputeVm: jest.fn(async () => ({
    status: instance,
    instance: {
      instance_id: "owner-write-instance",
      status: instance,
      public_ip: observedIp,
    },
  })),
  ensureProviderComputeSshAccess: jest.fn(async () => {}),
  stopProviderComputeVm: jest.fn(async () => {
    instance = "stopped";
  }),
  deleteProviderComputeVm: jest.fn(async () => {}),
  detachNebiusComputeVmForIntentionalStop: jest.fn(async () => {}),
  releaseProviderComputePublicAddress: jest.fn(async () => {}),
}));
// the readiness check passes
jest.mock("@cocalc/server/compute/vm-ssh-identity", () => ({
  ...jest.requireActual("@cocalc/server/compute/vm-ssh-identity"),
  withComputeVmControllerIdentity: async () => undefined,
}));
jest.mock("@cocalc/server/cloud/dns", () => ({
  ...jest.requireActual("@cocalc/server/cloud/dns"),
  deleteHostDns: jest.fn(async () => {}),
  ensureUnproxiedAddressDns: jest.fn(async () => ({ record_id: "dns-1" })),
}));
jest.mock("@cocalc/server/messages/admin-alert", () => ({
  __esModule: true,
  default: jest.fn(async () => {}),
}));
jest.mock("@cocalc/server/project-host/spend", () => ({
  ...jest.requireActual("@cocalc/server/project-host/spend"),
  reconcileDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
  closeDedicatedHostPurchaseSessionForAccount: jest.fn(async () => {}),
}));

const postgresIt = process.env.COCALC_TEST_USE_PGLITE ? it.skip : it;
const rate = { hourly_cost_usd: "0.01", pricing_snapshot: {} };
const ADDRESS = "192.0.2.9";

beforeAll(async () => {
  await before({ noConat: true });
  await ensureComputeWorkQueueSchema();
  await ensureComputeScheduledStopSchema();
}, 30000);
afterAll(after);
beforeEach(async () => {
  jest.clearAllMocks();
  duringAuthorization = undefined;
  instance = "running";
  observedIp = ADDRESS;
  await getPool().query("DELETE FROM compute_resource_work");
  await getPool().query("DELETE FROM compute_resource_events");
  await getPool().query("DELETE FROM compute_vms");
});
afterEach(() => jest.useRealTimers());

// the clock, faked for dates only (the database and timers are real)
function fakeClock() {
  jest.useFakeTimers({
    doNotFake: [
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "queueMicrotask",
      "hrtime",
      "performance",
    ],
    now: Date.now(),
  });
}

async function insertVm(fields: Record<string, any>): Promise<ComputeVmRow> {
  const { rows } = await getPool().query<ComputeVmRow>(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,provider,region,zone,machine_type,provider_instance_id,desired_pricing_model,effective_pricing_model,instance_generation,state,desired_state,stop_after_minutes,stop_generation,ready_at,public_ip,billing_state,metadata)
     VALUES ($1::uuid,$2,$3,'owner-write',$1::uuid::text || '.example',2,'account-prepaid','gcp','us-west1','us-west1-a','e2-small','owner-write-instance','on_demand','on_demand',1,$4,$5,NULL,1,$6,$7,'stopped',$8) RETURNING *`,
    [
      randomUUID(),
      randomUUID(),
      getConfiguredBayId(),
      fields.state,
      fields.desired_state,
      fields.ready_at ?? null,
      fields.public_ip ?? null,
      {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate },
        },
        ...(fields.metadata ?? {}),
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

const switchToPostpaid = (vm: ComputeVmRow) =>
  setVmFundingMode({
    account_id: vm.owner_account_id,
    id_or_name: vm.id,
    funding_mode: "account-postpaid",
    idempotency_key: randomUUID(),
  });

postgresIt(
  "a funding change awaiting authorization across readiness does not bring back the start's mark",
  async () => {
    fakeClock();
    const vm = await insertVm({
      state: "stopped",
      desired_state: "stopped",
      ready_at: new Date(Date.now() - 2 * 3600_000),
      public_ip: ADDRESS,
    });
    // the owner starts the VM: marked as awaiting readiness
    await requestScheduledVmState({
      vm,
      desired_state: "running",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    expect(
      (await getComputeVmById(vm.id))!.metadata?.start_awaiting_ready,
    ).toBe(true);
    // the funding change reads the VM (with the mark), and while it is
    // authorized the VM becomes ready (which clears the mark)
    duringAuthorization = async () => {
      await work((await getComputeVmById(vm.id))!, "reconcile");
      const ready = (await getComputeVmById(vm.id))!;
      expect(ready.state).toBe("ready");
      expect(ready.metadata?.start_awaiting_ready).toBeUndefined();
    };
    await switchToPostpaid(vm);
    expect(duringAuthorization).toBeUndefined();
    const switched = (await getComputeVmById(vm.id))!;
    expect(switched).toMatchObject({
      state: "ready",
      desired_state: "running",
      billing_state: "transitioning",
    });
    expect(switched.metadata?.billing?.pending_funding_mode).toBe(
      "account-postpaid",
    );
    expect(switched.metadata?.start_awaiting_ready).toBeUndefined();
    expect(switched.metadata?.runtime).toBeDefined();

    // the address then drifts, as seen by three spaced checks: a ready
    // session only alerts, and is never stopped
    observedIp = "198.51.100.7";
    for (let i = 0; i < PROVISION_FAILURE_LIMIT; i += 1) {
      jest.setSystemTime(Date.now() + 60_000);
      await expect(
        work((await getComputeVmById(vm.id))!, "reconcile"),
      ).rejects.toThrow("drifted");
    }
    const after = (await getComputeVmById(vm.id))!;
    expect(after.desired_state).toBe("running");
    expect(after.metadata?.provision_failures).toBeUndefined();
    expect(stopProviderComputeVm).not.toHaveBeenCalled();
    expect(jest.mocked(adminAlert)).toHaveBeenCalledTimes(1);
    expect(jest.mocked(adminAlert).mock.calls[0][0].subject).toContain(
      "lost readiness",
    );
  },
  30_000,
);

postgresIt(
  "a funding change awaiting authorization across a give-up keeps the give-up's mark",
  async () => {
    // a VM being brought up, one failure short of the limit, whose instance
    // runs without an address (so it is never ready)
    observedIp = undefined;
    const vm = await insertVm({
      state: "starting",
      desired_state: "running",
      metadata: {
        provision_failures: {
          count: PROVISION_FAILURE_LIMIT - 1,
          last_at: new Date(Date.now() - 3600_000).toISOString(),
          last_error: "Error: provider exploded",
        },
      },
    });
    // while the funding change is authorized, the last attempt fails: it is
    // given up, the provider stops it, and its stopped billing fails
    duringAuthorization = async () => {
      jest
        .mocked(reconcileDedicatedHostPurchaseSessionForAccount)
        .mockRejectedValueOnce(new Error("purchases unavailable"));
      await expect(work(vm, "reconcile")).rejects.toThrow(
        "purchases unavailable",
      );
    };
    await switchToPostpaid(vm);
    expect(duringAuthorization).toBeUndefined();
    const marked = (await getComputeVmById(vm.id))!;
    expect(marked.desired_state).toBe("stopped");
    expect(marked.metadata?.provision_failures).toMatchObject({
      count: PROVISION_FAILURE_LIMIT,
      stop_requested: true,
    });
    expect(marked.metadata?.provision_failures?.stopped_at).toBeTruthy();
    expect(marked.metadata?.billing?.pending_funding_mode).toBe(
      "account-postpaid",
    );
    // so the switch waits, and the next reconcile finishes the give-up
    await expect(
      handleComputeWork({
        id: randomUUID(),
        resource_kind: "vm",
        resource_id: vm.id,
        action: "funding_transition",
        idempotency_key: randomUUID(),
        payload: { funding_mode: "account-postpaid" },
      } as ComputeWorkRow),
    ).rejects.toBeInstanceOf(DeferredComputeWorkError);
    await work(marked, "reconcile");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({ state: "stopped", billing_state: "stopped" });
    expect(after.metadata?.provision_failures).toBeUndefined();
  },
  30_000,
);
