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
  deliverQueuedComputeAlerts,
  handleComputeWork,
  PER_START_GIVE_UP_ENV,
  PROVISION_FAILURE_LIMIT,
} from "@cocalc/server/compute/worker";
import { stopProviderComputeVm } from "@cocalc/server/compute/provider";
import { reconcileDedicatedHostPurchaseSessionForAccount } from "@cocalc/server/project-host/spend";
import adminAlert from "@cocalc/server/messages/admin-alert";
import {
  endPersonalVmFunding,
  endPersonalVolumeFunding,
} from "@cocalc/server/compute/funding/personal-stopped";
import {
  extendVmAutoStop,
  setVmFundingMode,
  setVmMachineType,
  setVmPricingModel,
  startVm,
} from "./compute";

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
jest.mock("@cocalc/server/compute/config", () => ({
  ...jest.requireActual("@cocalc/server/compute/config"),
  requireComputeVmStartAllowed: () => undefined,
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

// (its own tests are in vm-personal.integration.test.ts)
jest.mock("@cocalc/server/compute/funding/personal-stopped", () => ({
  endPersonalVmFunding: jest.fn(),
  endPersonalVolumeFunding: jest.fn(async () => true),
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
afterEach(() => {
  jest.useRealTimers();
  delete process.env[PER_START_GIVE_UP_ENV];
});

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
    // (with the per-start give-up on, a mark brought back would let drift
    // checks stop this ready VM)
    process.env[PER_START_GIVE_UP_ENV] = "1";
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
      // (what is charged until the worker switches)
      billing_state: "running",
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
    // (queued by the work; the maintenance pass delivers it)
    await deliverQueuedComputeAlerts();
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
    expect(marked.metadata?.billing?.pending_funding_mode).toBe(
      "account-postpaid",
    );
    // so the next reconcile finishes the give-up
    await work(marked, "reconcile");
    const after = (await getComputeVmById(vm.id))!;
    expect(after).toMatchObject({ state: "stopped", billing_state: "stopped" });
    expect(after.metadata?.provision_failures).toBeUndefined();
  },
  30_000,
);

postgresIt(
  "a switch whose work failed is retried by requesting the same mode again",
  async () => {
    // an accepted switch to postpaid, whose work failed for good
    const vm = await insertVm({
      state: "stopped",
      desired_state: "stopped",
      metadata: {
        billing: {
          funding_mode: "account-prepaid",
          stopped_rate: rate,
          running_rates: { on_demand: rate },
          pending_funding_mode: "account-postpaid",
        },
      },
    });
    await getPool().query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       VALUES ($1,'vm',$2,'funding_transition',$3,$4,'failed',1,NOW(),NOW())`,
      [randomUUID(), vm.id, randomUUID(), { funding_mode: "account-postpaid" }],
    );
    const queued = async () =>
      (
        await getPool().query(
          "SELECT payload FROM compute_resource_work WHERE resource_id=$1 AND action='funding_transition' AND state='queued'",
          [vm.id],
        )
      ).rows.map((row) => row.payload);
    // a different mode waits for the pending one
    await expect(
      setVmFundingMode({
        account_id: vm.owner_account_id,
        id_or_name: vm.id,
        funding_mode: "account-prepaid",
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow("already pending");
    expect(await queued()).toEqual([]);
    // the same mode queues the switch again
    await switchToPostpaid(vm);
    expect(await queued()).toEqual([{ funding_mode: "account-postpaid" }]);
  },
  30_000,
);

it("a stopped VM that its owner continued from a course starts as an ordinary one, once its last run is settled", async () => {
  const vm = await insertVm({
    state: "stopped",
    desired_state: "stopped",
    metadata: {
      billing: {
        stopped_rate: rate,
        running_rates: { on_demand: rate },
        course_funding: {
          source: { kind: "personal", consent_id: randomUUID() },
          stopped_vm: "kept",
          funding_epoch: randomUUID(),
          binding: {},
        },
      },
    },
  });
  const start = () =>
    startVm({
      account_id: vm.owner_account_id,
      id_or_name: vm.id,
      idempotency_key: `start-${vm.id}`,
    });
  const queued = async () =>
    (
      await getPool().query(
        "SELECT action FROM compute_resource_work WHERE resource_id=$1",
        [vm.id],
      )
    ).rows.map((row) => row.action);
  jest.mocked(endPersonalVmFunding).mockResolvedValueOnce(undefined);
  await expect(start()).rejects.toThrow("still being settled");
  expect(await queued()).toEqual([]);
  expect((await getComputeVmById(vm.id))!.desired_state).toBe("stopped");
  const home_volume_id = randomUUID();
  jest.mocked(endPersonalVmFunding).mockImplementationOnce(async (id) => {
    await getPool().query(
      "UPDATE compute_vms SET metadata=metadata #- '{billing,course_funding}' WHERE id=$1",
      [id],
    );
    return { ...(await getComputeVmById(id))!, home_volume_id };
  });
  await start();
  expect(endPersonalVolumeFunding).toHaveBeenCalledWith(home_volume_id);
  expect((await getComputeVmById(vm.id))!.desired_state).toBe("running");
  expect(await queued()).toEqual(["reconcile"]);
});

// (between the stored end of its agreement and the last settlement nothing about its
// price may change; and what was approved with an earlier text can't start at all)
it.each([
  ["that ends", { stopped_vm: "kept", ended_at: new Date().toISOString() }],
  ["that was approved with an earlier text", {}],
])(
  "a stopped VM with a personal agreement %s can't change its funding or machine",
  async (_, funding) => {
    const vm = await insertVm({
      state: "stopped",
      desired_state: "stopped",
      metadata: {
        billing: {
          stopped_rate: rate,
          running_rates: { on_demand: rate },
          course_funding: {
            source: { kind: "personal", consent_id: randomUUID() },
            funding_epoch: randomUUID(),
            binding: { source: { kind: "personal" } },
            ...funding,
          },
        },
      },
    });
    const opts = {
      account_id: vm.owner_account_id,
      id_or_name: vm.id,
      idempotency_key: randomUUID(),
    };
    const refused = "requires a new sponsored reservation";
    await expect(switchToPostpaid(vm)).rejects.toThrow(refused);
    await expect(
      setVmMachineType({ ...opts, machine_type: "e2-medium" } as any),
    ).rejects.toThrow(refused);
    if (!Object.keys(funding).length) {
      await expect(startVm(opts)).rejects.toThrow();
      expect(endPersonalVmFunding).not.toHaveBeenCalled();
    }
    const row = (await getComputeVmById(vm.id))!;
    expect(row.desired_state).toBe("stopped");
    expect(row.metadata).toEqual(vm.metadata);
  },
);

it("an auto-stop extension that waited for fresh auth does not restart a VM that stopped meanwhile", async () => {
  const stop_at = new Date(Date.now() + 10 * 60_000);
  const vm = await insertVm({
    state: "ready",
    desired_state: "running",
    ready_at: new Date(),
  });
  await getPool().query(
    "UPDATE compute_vms SET stop_at=$2, stop_generation=1 WHERE id=$1",
    [vm.id, stop_at],
  );
  const extend = async () =>
    await extendVmAutoStop({
      account_id: vm.owner_account_id,
      id_or_name: vm.id,
      extend_minutes: 60,
      stop_generation: 1,
      idempotency_key: randomUUID(),
    });
  // (control) while it runs
  expect((await extend()).stop_at).toEqual(
    new Date(stop_at.valueOf() + 60 * 60_000),
  );
  duringAuthorization = async () => {
    await requestScheduledVmState({
      vm: (await getComputeVmById(vm.id))!,
      desired_state: "stopped",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
  };
  await expect(extend()).rejects.toThrow("no longer running");
  expect(duringAuthorization).toBeUndefined();
  expect((await getComputeVmById(vm.id))!.desired_state).toBe("stopped");
});

describe("the owner changes a stopped VM's pricing", () => {
  type Model = "spot" | "on_demand";
  const stoppedVm = async (desired: Model, effective = desired) => {
    const vm = await insertVm({
      state: "stopped",
      desired_state: "stopped",
      ready_at: new Date(Date.now() - 3600_000),
      public_ip: ADDRESS,
      metadata: {
        billing: {
          stopped_rate: rate,
          running_rates: { on_demand: rate, spot: rate },
        },
      },
    });
    await getPool().query(
      `UPDATE compute_vms SET desired_pricing_model=$2, effective_pricing_model=$3,
              on_demand_hourly_price='0.01', spot_hourly_price='0.005' WHERE id=$1`,
      [vm.id, desired, effective],
    );
    return vm;
  };
  const change = async (vm: ComputeVmRow, pricing_model: Model) =>
    await setVmPricingModel({
      account_id: vm.owner_account_id,
      id_or_name: vm.id,
      pricing_model,
      idempotency_key: randomUUID(),
    });
  const stored = async (vm: ComputeVmRow) => {
    const row = (await getComputeVmById(vm.id))!;
    return [row.desired_pricing_model, row.effective_pricing_model];
  };

  it.each([
    ["on_demand", "spot"],
    ["spot", "on_demand"],
  ] as const)(
    "from %s to %s and back, and once more: it is stored each time",
    async (from, to) => {
      const vm = await stoppedVm(from);
      for (const model of [to, from, to]) {
        expect(await change(vm, model)).toMatchObject({
          desired_pricing_model: model,
          effective_pricing_model: model,
        });
        expect(await stored(vm)).toEqual([model, model]);
      }
    },
  );

  it.each(["gcp", "nebius"])(
    "to Standard, if it is Spot though Standard was wanted already: %s",
    async (provider) => {
      const vm = await stoppedVm("on_demand", "spot");
      await getPool().query("UPDATE compute_vms SET provider=$2 WHERE id=$1", [
        vm.id,
        provider,
      ]);
      expect(await change(vm, "on_demand")).toMatchObject({
        desired_pricing_model: "on_demand",
        effective_pricing_model: "on_demand",
      });
      expect(await stored(vm)).toEqual(["on_demand", "on_demand"]);
    },
  );

  it("to Spot, if it only fell back to Standard: nothing changes", async () => {
    const vm = await stoppedVm("spot", "on_demand");
    const before = await getComputeVmById(vm.id);
    await change(vm, "spot");
    expect(await getComputeVmById(vm.id)).toEqual(before);
    for (const table of ["compute_resource_work", "compute_resource_events"]) {
      const { rows } = await getPool().query(
        `SELECT 1 FROM ${table} WHERE resource_id=$1`,
        [vm.id],
      );
      expect(rows).toEqual([]);
    }
  });

  /** It is started and becomes ready. Whether the worker looks for Spot then. */
  const looksForSpot = async (vm: ComputeVmRow) => {
    await requestScheduledVmState({
      vm: (await getComputeVmById(vm.id))!,
      desired_state: "running",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    for (let n = 0; n < 2; n += 1) {
      await work((await getComputeVmById(vm.id))!, "reconcile");
    }
    expect((await getComputeVmById(vm.id))!.state).toBe("ready");
    const { rows } = await getPool().query(
      "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND action='probe_spot'",
      [vm.id],
    );
    return rows.length > 0;
  };

  it("to Standard: the worker doesn't take it back to Spot", async () => {
    const vm = await stoppedVm("spot");
    await change(vm, "on_demand");
    expect(await looksForSpot(vm)).toBe(false);
    // (unlike one that only fell back)
    expect(await looksForSpot(await stoppedVm("spot", "on_demand"))).toBe(true);
  });
});
