/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// A course-funded VM whose /home is a cloud /home keeps nothing when it
// stops (its stop deletes the server and its boot disk), so its stopped rate
// is zero and its sponsored reservation covers only the run: no protected
// stopped storage. The zero is accepted only when the VM's own row on this
// bay (its owning bay) says it is a cloud /home VM; any other zero is refused,
// and a positive run rate is still required.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type { ReserveComputeVmFundingRequest } from "@cocalc/util/compute-vm-funding";
import { toDecimal } from "@cocalc/util/money";
import { getComputeVmById } from "../db";
import { withFundingAccountTransaction } from "./backing";
import { createCourseFundingPoolInTransaction } from "./pools";
import {
  meterCourseVm,
  requireCourseVmService,
  reserveCourseVmLaunch,
} from "./vm-funding";
import { prepareCourseVmRestart } from "./vm-restart";
import {
  quoteVmFunding,
  reserveComputeVmFundingLocal,
} from "./vm-reservations";
import { fundingResourceFixtures } from "./__tests__/resource-fixtures";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";

jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ compute_vm_course_funding_enabled: true }),
}));

const ZERO = "0.0000000000";
const NOT_CLOUD_HOME = /Only a cloud \/home VM has no stopped storage/;

const resources = fundingResourceFixtures();
const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "cloud-home-course-launch-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterAll(async () => {
  try {
    await resources.cleanup();
  } finally {
    stopRollout?.();
    await after();
    if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
  }
});

/** A course-funded VM row, about to launch, as createVm stores it. */
async function courseVm({
  provider = "nebius",
  // (null: no cloud /home)
  cloud_home = true as unknown,
  home_volume_id = null as string | null,
  run_rate = "6",
  // (null: none recorded)
  stopped_rate = ZERO as string | null,
}: {
  provider?: string;
  cloud_home?: unknown;
  home_volume_id?: string | null;
  run_rate?: string;
  stopped_rate?: string | null;
} = {}) {
  const payer = randomUUID(),
    student = randomUUID(),
    vmId = randomUUID(),
    epoch = randomUUID();
  resources.add(payer, student);
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1),($2)", [
    payer,
    student,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [payer],
  );
  const allocation = await withFundingAccountTransaction(payer, (db) =>
    createCourseFundingPoolInTransaction(db, {
      payer_account_id: payer,
      operation_id: randomUUID(),
      terms: {
        course_project_id: randomUUID(),
        course_instance_id: randomUUID(),
        currency: "USD",
        lane: "prepaid",
        amount_usd: "50",
        allow_overcommit: false,
        starts_at: new Date(Date.now() - 1000).toISOString(),
        ends_at: new Date(Date.now() + 86400_000).toISOString(),
        recipients: [{ beneficiary_account_id: student, amount_usd: "50" }],
      },
    }),
  );
  const source = {
    kind: "course" as const,
    pool_id: allocation.pool.id,
    grant_id: allocation.grants[0].id,
    payer_account_id: payer,
  };
  const rate = { hourly_cost_usd: run_rate, pricing_snapshot: { provider } };
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,state,desired_state,stop_generation,provider,instance_generation,home_volume_id,metadata,effective_pricing_model,desired_pricing_model,created_at)
    VALUES ($1,$2,$3,'cloud-home-course',$1::uuid::text || '.example',2,'account-prepaid','requested','running',1,$4,1,$5,$6,'on_demand','on_demand',NOW())`,
    [
      vmId,
      student,
      getConfiguredBayId(),
      provider,
      home_volume_id,
      {
        ...(cloud_home == null ? {} : { cloud_home, temporary_home: true }),
        billing: {
          course_funding: { source, funding_epoch: epoch },
          // (a cloud /home VM is created on demand: create refuses Spot)
          running_rates: { on_demand: rate },
          ...(stopped_rate == null
            ? {}
            : { stopped_rate: { hourly_cost_usd: stopped_rate } }),
        },
      },
    ],
  );
  const vm = (await getComputeVmById(vmId))!;
  return { payer, student, vm, source, epoch };
}

/** The reservation request the owning bay sends for this VM's launch. */
function launchRequest(
  f: Awaited<ReturnType<typeof courseVm>>,
  overrides: Partial<ReserveComputeVmFundingRequest> = {},
): ReserveComputeVmFundingRequest {
  return {
    account_id: f.payer,
    source: f.source,
    resource_id: f.vm.id,
    resource_generation: 1,
    funding_epoch: f.epoch,
    owner_account_id: f.student,
    owning_bay_id: getConfiguredBayId(),
    provider: f.vm.provider,
    hourly_cost_usd: "6",
    storage_hourly_cost_usd: ZERO,
    pricing_snapshot: { provider: f.vm.provider },
    requested_until: new Date(Date.now() + 25 * 60_000).toISOString(),
    ...overrides,
  };
}

async function reservations(vmId: string): Promise<number> {
  const { rows } = await getPool().query(
    "SELECT 1 FROM compute_funding_reservations WHERE resource_id=$1",
    [vmId],
  );
  return rows.length;
}

/** Run the reserved VM for one minute, stop it, and settle the run. */
async function runOneMinuteAndStop(vmId: string, reservationId: string) {
  const start = new Date(Date.now() - 120_000);
  const stop = new Date(start.valueOf() + 60_000);
  await getPool().query(
    "UPDATE compute_funding_reservations SET dispatched_at=$2 WHERE id=$1",
    [reservationId, new Date(start.valueOf() - 60_000)],
  );
  await getPool().query(
    "INSERT INTO compute_vm_instances (id,vm_id,generation,running_at,stopped_at) VALUES ($1,$2,1,$3,$4)",
    [randomUUID(), vmId, start, stop],
  );
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=$2 WHERE id=$1",
    [vmId, stop],
  );
  await meterCourseVm((await getComputeVmById(vmId))!);
}

async function coursePurchases(epoch: string): Promise<string[]> {
  const { rows } = await getPool().query(
    "SELECT cost::text FROM purchases WHERE tag=$1 ORDER BY id",
    [`course-compute:${epoch}`],
  );
  return rows.map((r) => r.cost);
}

describe("a course-funded cloud /home VM", () => {
  it("launches with no protected stopped storage and settles only its run", async () => {
    const f = await courseVm();
    const reserved = await reserveCourseVmLaunch(f.vm);
    const binding = reserved.metadata.billing.course_funding.binding;
    expect(binding.protected_usd).toBe(ZERO);
    // 6 USD/h for the 25-minute launch horizon, nothing for storage
    expect(toDecimal(binding.authorized_usd).eq("2.5")).toBe(true);
    const {
      rows: [row],
    } = await getPool().query(
      "SELECT protected_usd::text,authorized_usd::text FROM compute_funding_reservations WHERE id=$1",
      [binding.reservation_id],
    );
    expect(row.protected_usd).toBe(ZERO);
    expect(toDecimal(row.authorized_usd).eq("2.5")).toBe(true);

    await requireCourseVmService(reserved, true);
    await runOneMinuteAndStop(f.vm.id, binding.reservation_id);
    // one minute at 6 USD/h; the stopped time costs nothing
    expect(await coursePurchases(f.epoch)).toEqual(["0.1000000000"]);
    const {
      rows: [settled],
    } = await getPool().query(
      "SELECT spent_usd::text,protected_usd::text,state FROM compute_funding_reservations WHERE id=$1",
      [binding.reservation_id],
    );
    expect(settled).toEqual({
      spent_usd: "0.1000000000",
      protected_usd: ZERO,
      state: "settling",
    });

    // its restart (vm-restart.ts) reserves the next run, again with no
    // storage: the VM's row decides, not a recorded stopped rate
    await getPool().query(
      `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,stopped_rate}','{"hourly_cost_usd":"0.01"}') WHERE id=$1`,
      [f.vm.id],
    );
    const stopped = (await getComputeVmById(f.vm.id))!;
    const restart = await prepareCourseVmRestart(stopped, randomUUID(), null);
    expect(restart!.binding.resource_generation).toBe(2);
    expect(restart!.binding.protected_usd).toBe(ZERO);
    expect(toDecimal(restart!.binding.authorized_usd).gt(0)).toBe(true);
  });

  it("derives the zero from the VM, not from a recorded stopped rate", async () => {
    const f = await courseVm({ stopped_rate: null });
    const reserved = await reserveCourseVmLaunch(f.vm);
    expect(reserved.metadata.billing.course_funding.binding.protected_usd).toBe(
      ZERO,
    );
  });

  it("still protects stopped storage for a VM that keeps its boot disk (the 0.01 USD/h control)", async () => {
    const f = await courseVm({ cloud_home: null, stopped_rate: "0.01" });
    const reserved = await reserveCourseVmLaunch(f.vm);
    const binding = reserved.metadata.billing.course_funding.binding;
    // 0.01 USD/h for 72 h of storage plus the horizon and margin, rounded up
    expect(binding.protected_usd).toBe("0.7300000000");
    await requireCourseVmService(reserved, true);
    await runOneMinuteAndStop(f.vm.id, binding.reservation_id);
    expect(await coursePurchases(f.epoch)).toEqual(["0.1000000000"]);
  });

  it("still requires a positive run rate", async () => {
    for (const vm of [
      { run_rate: "0" },
      { run_rate: "0", cloud_home: null, stopped_rate: "0.01" },
    ]) {
      const f = await courseVm(vm);
      await expect(reserveCourseVmLaunch(f.vm)).rejects.toThrow(
        "Funding amount must be positive.",
      );
      expect(await reservations(f.vm.id)).toBe(0);
    }
  });
});

describe("a zero stopped rate is refused unless verified on the VM's row", () => {
  it("refuses a VM with a provider disk as its /home", async () => {
    const f = await courseVm({ home_volume_id: randomUUID() });
    await expect(
      reserveComputeVmFundingLocal(launchRequest(f)),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a VM whose stop deletes its disk but has no cloud /home", async () => {
    const f = await courseVm({ provider: "hyperstack", cloud_home: null });
    await expect(reserveCourseVmLaunch(f.vm)).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a cloud /home marker of the wrong type", async () => {
    const f = await courseVm({ cloud_home: "true" });
    await expect(
      reserveComputeVmFundingLocal(launchRequest(f)),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a stopped rate of the wrong type, from this bay or another", async () => {
    const f = await courseVm();
    for (const owning_bay_id of [getConfiguredBayId(), "another-bay"]) {
      await expect(
        reserveComputeVmFundingLocal(
          launchRequest(f, {
            storage_hourly_cost_usd: 0 as any,
            owning_bay_id,
          }),
        ),
      ).rejects.toThrow(/decimal strings/);
    }
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a zero for a VM deleted before its first reservation", async () => {
    const f = await courseVm();
    await getPool().query(
      "UPDATE compute_vms SET deleted_at=NOW(),state='deleted',desired_state='deleted' WHERE id=$1",
      [f.vm.id],
    );
    await expect(
      reserveComputeVmFundingLocal(launchRequest(f)),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a zero for another resource kind", async () => {
    const f = await courseVm();
    await expect(
      reserveComputeVmFundingLocal(
        launchRequest(f, { resource_kind: "compute-volume" }),
      ),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses an unverified zero from another bay", async () => {
    const f = await courseVm();
    await expect(
      reserveComputeVmFundingLocal(
        launchRequest(f, { owning_bay_id: "another-bay" }),
      ),
    ).rejects.toThrow(/verified only on its owning bay/);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a zero for a VM this bay doesn't have", async () => {
    const f = await courseVm();
    await expect(
      reserveComputeVmFundingLocal(
        launchRequest(f, { resource_id: randomUUID() }),
      ),
    ).rejects.toThrow(NOT_CLOUD_HOME);
  });

  it("refuses a zero for a VM another bay owns", async () => {
    const f = await courseVm();
    await getPool().query(
      "UPDATE compute_vms SET owning_bay_id='another-bay' WHERE id=$1",
      [f.vm.id],
    );
    await expect(
      reserveComputeVmFundingLocal(launchRequest(f)),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
  });

  it("refuses a zero when the VM's owner or provider differs", async () => {
    const f = await courseVm();
    await getPool().query(
      "UPDATE compute_vms SET owner_account_id=$2 WHERE id=$1",
      [f.vm.id, randomUUID()],
    );
    await expect(
      reserveComputeVmFundingLocal(launchRequest(f)),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    const g = await courseVm({ provider: "gcp" });
    await expect(
      reserveComputeVmFundingLocal(launchRequest(g, { provider: "nebius" })),
    ).rejects.toThrow(NOT_CLOUD_HOME);
    expect(await reservations(f.vm.id)).toBe(0);
    expect(await reservations(g.vm.id)).toBe(0);
  });
});

describe("the quote", () => {
  const now = new Date("2026-12-22T00:00:00Z");
  const until = new Date(now.valueOf() + 20 * 60_000);

  it("protects nothing for a verified VM without stopped storage", () => {
    const quote = quoteVmFunding({
      hourly_cost_usd: "1",
      storage_hourly_cost_usd: ZERO,
      now,
      until,
      no_stopped_storage: true,
    });
    expect(quote.protected_usd).toBe(ZERO);
    expect(quote.authorized_usd).toBe("0.3400000000");
  });

  it("refuses a zero stopped rate unless verified, and a positive one with the verification", () => {
    expect(() =>
      quoteVmFunding({
        hourly_cost_usd: "1",
        storage_hourly_cost_usd: ZERO,
        now,
        until,
      }),
    ).toThrow("Funding amount must be positive.");
    expect(() =>
      quoteVmFunding({
        hourly_cost_usd: "1",
        storage_hourly_cost_usd: "0.01",
        now,
        until,
        no_stopped_storage: true,
      }),
    ).toThrow(NOT_CLOUD_HOME);
    expect(
      quoteVmFunding({
        hourly_cost_usd: "1",
        storage_hourly_cost_usd: "0.01",
        now,
        until,
      }).protected_usd,
    ).toBe("0.7300000000");
  });
});
