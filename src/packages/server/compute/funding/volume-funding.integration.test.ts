/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { withFundingAccountTransaction } from "./backing";
import { createCourseFundingPoolInTransaction } from "./pools";
import { setPolicy } from "./__tests__/policy-source";
import {
  enforceComputeVolumeFunding,
  handleComputeWork,
  processComputeWorkWithLease,
  settleNeverCreatedComputeVolume,
  CREATE_OUTCOME_UNKNOWN_MS,
  SettleNeverCreatedRefused,
  volumeWorkForTests,
} from "../worker";
import { finalizeClosingCourseFundingPoolInTransaction } from "./pool-lifecycle";
import {
  ProviderVolumeObservedError,
  RetryableComputeWorkError,
  UNKNOWN_CREATE_OUTCOME_STATE,
} from "../retryable-error";
import {
  clearComputeVolumeProviderPending,
  getComputeVolumeById,
  markComputeVolumeDeleteRequested,
  recordComputeVolumeCreateAttempt,
  setComputeVolumeProviderPending,
  updateComputeVolume,
} from "../volume-db";
import {
  ensureProviderComputeVolume,
  inspectProviderComputeVolume,
  resizeProviderComputeVolume,
  deleteProviderComputeVolume,
  detachProviderComputeHomeVolume,
  providerComputeVolumeSettlementAbsent,
} from "../provider";
import {
  reserveCourseVolume,
  meterCourseVolume,
  courseVolumeBinding,
  requireCourseVolumeService,
  enforceCourseVolumeFunding,
  endCourseVolumeService,
  assertCourseVolumeAttachable,
  publicVolumeFundingStatus,
  enqueueCourseVolumeDeadlines,
} from "./volume-funding";
import { reserveCourseVolumeGrowth } from "./volume-growth";
import {
  recoverCourseVolumeFunding,
  recoverTerminalCourseVolumeFunding,
} from "./volume-recovery";
import { fundingResourceFixtures } from "./__tests__/resource-fixtures";
import {
  assertFundingExposureAvailable,
  courseStoragePastDeadlineUsd,
  FUNDING_RESERVATION_EXPOSURE_SQL,
} from "./exposure";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";
import {
  ComputeWorkLeaseLostError,
  runWithComputeWorkLease,
} from "../work-lease";

jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_course_funding_enabled: true,
    // (every managed VM provider's switch on, as on a site that uses them)
    compute_vm_gcp_enabled: true,
    project_hosts_nebius_enabled: true,
    compute_vm_hyperstack_enabled: true,
    compute_vm_runpod_enabled: true,
  }),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));
jest.mock("../provider", () => ({
  ensureProviderComputeVolume: jest.fn(),
  inspectProviderComputeVolume: jest.fn(),
  resizeProviderComputeVolume: jest.fn(),
  deleteProviderComputeVolume: jest.fn(),
  detachProviderComputeHomeVolume: jest.fn(),
  providerComputeVolumeSettlementAbsent: jest.fn(),
}));
const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
const fixtures = fundingResourceFixtures();
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "volume-funding-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
afterAll(async () => {
  try {
    await fixtures.cleanup();
  } finally {
    stopRollout?.();
    await after();
    if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
  }
});
beforeEach(() => {
  jest.clearAllMocks();
  (ensureProviderComputeVolume as jest.Mock).mockResolvedValue({
    size_gb: 10,
    users: [],
  });
  (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
    size_gb: 10,
    users: [],
  });
  (resizeProviderComputeVolume as jest.Mock).mockResolvedValue(undefined);
  (deleteProviderComputeVolume as jest.Mock).mockResolvedValue(undefined);
});

async function fixture(provider: "gcp" | "nebius" = "gcp") {
  const payer = randomUUID(),
    student = randomUUID(),
    id = randomUUID(),
    epoch = randomUUID();
  fixtures.add(payer, student);
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1),($2)", [
    payer,
    student,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [payer],
  );
  setPolicy(student, {
    has_active_second_factor: false,
    has_payment_method: false,
    can_create_hosts: false,
  });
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
    kind: "course",
    pool_id: allocation.pool.id,
    grant_id: allocation.grants[0].id,
    payer_account_id: payer,
  };
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,
    size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
    VALUES ($1,'funded-home',$2,$3,$4,'us-central1','us-central1-a','home','account-prepaid',10,10,10,'requested','ready','detached',0,NOW(),$5)`,
    [
      id,
      student,
      getConfiguredBayId(),
      provider,
      {
        billing: {
          funding_mode: "account-prepaid",
          rate: { hourly_cost_usd: "0.01", pricing_snapshot: { provider } },
          course_funding: { source, funding_epoch: epoch },
        },
      },
    ],
  );
  return {
    payer,
    student,
    id,
    source,
    epoch,
    volume: (await getComputeVolumeById(id))!,
  };
}
const work = (id: string, action: string, payload = {}) =>
  handleComputeWork({
    resource_kind: "volume",
    resource_id: id,
    action,
    payload,
  } as any);

it.each(["gcp", "nebius"] as const)(
  "reserves before the actual %s worker creates storage, and failed create charges nobody",
  async (provider) => {
    const f = await fixture(provider);
    (ensureProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async () => {
        const row = (await getComputeVolumeById(f.id))!;
        expect(courseVolumeBinding(row).egress_usd).toBe("0");
        const {
          rows: [reservation],
        } = await getPool().query(
          "SELECT state FROM compute_funding_reservations WHERE resource_id=$1",
          [f.id],
        );
        expect(reservation.state).toBe("dispatched");
        throw Error("provider failed before creation");
      },
    );
    await expect(work(f.id, "provision_volume")).rejects.toThrow(
      /provider failed/,
    );
    await meterCourseVolume((await getComputeVolumeById(f.id))!);
    expect(
      (
        await getPool().query(
          "SELECT id FROM purchases WHERE tag LIKE 'course-compute:%' AND account_id=$1",
          [f.payer],
        )
      ).rows,
    ).toHaveLength(0);
    await work(f.id, "provision_volume");
    const ready = (await getComputeVolumeById(f.id))!;
    expect(ready.ready_at).toBeInstanceOf(Date);
    expect(courseVolumeBinding(ready).payer_account_id).toBe(f.payer);
    expect(ready.owner_account_id).toBe(f.student);
    expect(
      (
        await getPool().query("SELECT id FROM purchases WHERE account_id=$1", [
          f.student,
        ])
      ).rows,
    ).toHaveLength(0);
  },
);

it("recovers a provider creation reply by inspection without recreating the disk", async () => {
  const f = await fixture();
  await reserveCourseVolume(f.volume);
  await work(f.id, "reconcile_volume");
  expect(ensureProviderComputeVolume).not.toHaveBeenCalled();
  expect((await getComputeVolumeById(f.id))!.ready_at).toBeInstanceOf(Date);
});

it("preserves authoritative funding when an old provider metadata snapshot is written", async () => {
  const f = await fixture();
  const reserved = await reserveCourseVolume(f.volume);
  await updateComputeVolume(f.id, {
    metadata: { ...f.volume.metadata, provider: { size_gb: 10 } },
  });
  expect(courseVolumeBinding((await getComputeVolumeById(f.id))!)).toEqual(
    courseVolumeBinding(reserved),
  );
});

it("reserves growth before resize, replays its operation, and starts incremental metering only after provider confirmation", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  const opts = {
    operation_id: randomUUID(),
    expected_funding_version: f.epoch,
    size_gb: 20,
    rate: { hourly_cost_usd: "0.02", pricing_snapshot: { provider: "gcp" } },
  };
  let volume = await reserveCourseVolumeGrowth(
    (await getComputeVolumeById(f.id))!,
    opts,
  );
  volume = await reserveCourseVolumeGrowth(volume, opts);
  expect(
    (
      await getPool().query(
        "SELECT id FROM compute_funding_reservations WHERE resource_id=$1",
        [f.id],
      )
    ).rows,
  ).toHaveLength(2);
  expect(
    volume.metadata.billing.course_funding.growth[0].started_at,
  ).toBeUndefined();
  (inspectProviderComputeVolume as jest.Mock).mockResolvedValue({
    size_gb: 20,
    users: [],
  });
  await work(f.id, "resize_volume");
  const grown = (await getComputeVolumeById(f.id))!;
  expect(grown.size_gb).toBe(20);
  expect(
    grown.metadata.billing.course_funding.growth[0].started_at,
  ).toBeDefined();
  await expect(
    reserveCourseVolumeGrowth(grown, { ...opts, size_gb: 30 }),
  ).rejects.toThrow(/changed size/);
  expect(publicVolumeFundingStatus(grown)!.source).toEqual({
    kind: "course",
    pool_id: f.source.pool_id,
    grant_id: f.source.grant_id,
  });
  expect(publicVolumeFundingStatus(grown)!.payer_account_id).toBeUndefined();
});

it("fences a stale resize after provider success and preserves the successor's deletion", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  await reserveCourseVolumeGrowth((await getComputeVolumeById(f.id))!, {
    operation_id: randomUUID(),
    expected_funding_version: f.epoch,
    size_gb: 20,
    rate: { hourly_cost_usd: "0.02", pricing_snapshot: { provider: "gcp" } },
  });
  const workId = randomUUID();
  await getPool().query(
    `INSERT INTO compute_resource_work
      (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
     VALUES ($1,'volume',$2,'resize_volume',$3,'{}','in_progress',1,'worker-stale',NOW(),NOW(),NOW())`,
    [workId, f.id, `stale-resize:${f.id}`],
  );
  let providerStarted!: () => void;
  let releaseProvider!: () => void;
  const started = new Promise<void>((resolve) => (providerStarted = resolve));
  const release = new Promise<void>((resolve) => (releaseProvider = resolve));
  (resizeProviderComputeVolume as jest.Mock).mockImplementationOnce(
    async () => {
      providerStarted();
      await release;
    },
  );
  const stale = runWithComputeWorkLease(
    { id: workId, worker_id: "worker-stale", attempt: 1 },
    async () =>
      await handleComputeWork({
        id: workId,
        resource_kind: "volume",
        resource_id: f.id,
        action: "resize_volume",
        payload: {},
        attempt: 1,
      } as any),
  );
  await started;
  await getPool().query(
    `UPDATE compute_resource_work
        SET locked_by='worker-current',attempt=2,locked_at=NOW(),updated_at=NOW()
      WHERE id=$1`,
    [workId],
  );
  await getPool().query(
    `UPDATE compute_volumes
        SET state='deleted',desired_state='deleted',deleted_at=NOW(),updated_at=NOW()
      WHERE id=$1`,
    [f.id],
  );
  releaseProvider();
  await expect(stale).rejects.toBeInstanceOf(ComputeWorkLeaseLostError);
  const volume = (await getComputeVolumeById(f.id))!;
  expect(volume.state).toBe("deleted");
  expect(volume.desired_state).toBe("deleted");
  expect(
    volume.metadata.billing.course_funding.growth[0].started_at,
  ).toBeUndefined();
});

it.each([true, false])(
  "worker resumes committed growth after a lost reply (binding saved: %s) without reserving twice",
  async (bindingSaved) => {
    const f = await fixture();
    await work(f.id, "provision_volume");
    await reserveCourseVolumeGrowth((await getComputeVolumeById(f.id))!, {
      operation_id: randomUUID(),
      expected_funding_version: f.epoch,
      size_gb: 20,
      rate: { hourly_cost_usd: "0.02", pricing_snapshot: { provider: "gcp" } },
    });
    await getPool().query(
      `UPDATE compute_volumes SET desired_size_gb=10,state='ready',
    metadata=jsonb_set(metadata,'{billing,rate}',$2::jsonb) WHERE id=$1`,
      [f.id, JSON.stringify(f.volume.metadata.billing.rate)],
    );
    if (!bindingSaved)
      await getPool().query(
        "UPDATE compute_volumes SET metadata=metadata #- '{billing,course_funding,growth,0,binding}' WHERE id=$1",
        [f.id],
      );
    (inspectProviderComputeVolume as jest.Mock)
      .mockResolvedValueOnce({ size_gb: 10, users: [] })
      .mockResolvedValue({ size_gb: 20, users: [] });
    await work(f.id, "reconcile_volume");
    expect(resizeProviderComputeVolume).toHaveBeenCalledTimes(1);
    expect((await getComputeVolumeById(f.id))!.size_gb).toBe(20);
    expect(
      (
        await getPool().query(
          "SELECT id FROM compute_funding_reservations WHERE resource_id=$1",
          [f.id],
        )
      ).rows,
    ).toHaveLength(2);
  },
);

it("stops an attached VM on revocation, retains the independently funded disk, and denies attach or lane-switch bypasses", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  const vm = randomUUID();
  await getPool().query(
    "INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,home_volume_id,state,desired_state) VALUES ($1,$2,$3,$4,'ready','running')",
    [vm, f.student, getConfiguredBayId(), f.id],
  );
  await updateComputeVolume(f.id, {
    attached_vm_id: vm,
    attachment_state: "attached",
  });
  await getPool().query(
    "UPDATE compute_funding_grants SET state='revoked' WHERE id=$1",
    [f.source.grant_id],
  );
  await enforceCourseVolumeFunding((await getComputeVolumeById(f.id))!);
  const retained = (await getComputeVolumeById(f.id))!;
  expect(retained.deleted_at).toBeNull();
  expect(publicVolumeFundingStatus(retained)!.state).toBe("protected");
  expect(
    (
      await getPool().query(
        "SELECT desired_state FROM compute_vms WHERE id=$1",
        [vm],
      )
    ).rows[0].desired_state,
  ).toBe("stopped");
  expect(() => assertCourseVolumeAttachable(retained)).toThrow(
    /protected storage/,
  );
  await expect(
    work(f.id, "funding_transition", { funding_mode: "account-prepaid" }),
  ).rejects.toThrow(/separately approved/);
  expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
});

it("recovers an existing lost reservation after cancellation without minting another, and finalizes deleted GCP storage without VM egress", async () => {
  const f = await fixture();
  const bound = await reserveCourseVolume(f.volume);
  await getPool().query(
    "UPDATE compute_volumes SET metadata=metadata #- '{billing,course_funding,binding}',desired_state='deleted',deleted_at=NOW() WHERE id=$1",
    [f.id],
  );
  await recoverTerminalCourseVolumeFunding();
  const recovered = await recoverCourseVolumeFunding(
    (await getComputeVolumeById(f.id))!,
  );
  expect(courseVolumeBinding(recovered).reservation_id).toBe(
    courseVolumeBinding(bound).reservation_id,
  );
  const {
    rows: [reservation],
  } = await getPool().query(
    "SELECT state,spent_usd,released_usd FROM compute_funding_reservations WHERE resource_id=$1",
    [f.id],
  );
  expect(reservation.state).toBe("settled");
  expect(Number(reservation.spent_usd)).toBe(0);
  expect(Number(reservation.released_usd)).toBeGreaterThan(0);
  expect(publicVolumeFundingStatus(recovered)).toMatchObject({
    state: "closed",
    committed_usd: "0.0000000000",
    remaining_usd: "0.0000000000",
    protected_storage_usd: "0.0000000000",
  });
  await getPool().query(
    "UPDATE compute_volumes SET metadata=metadata #- '{billing,course_funding,committed_usd}' WHERE id=$1",
    [f.id],
  );
  await recoverTerminalCourseVolumeFunding();
  expect(
    publicVolumeFundingStatus((await getComputeVolumeById(f.id))!)!
      .committed_usd,
  ).toBe("0.0000000000");
});

it("past its storage deadline, a course volume is kept: no deletion is queued (stop first, never delete first)", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  const volume = (await getComputeVolumeById(f.id))!;
  const binding = courseVolumeBinding(volume);
  binding.stop_at = new Date(Date.now() - 1000).toISOString();
  binding.storage_delete_at = new Date(Date.now() - 500).toISOString();
  await getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,binding}',$2::jsonb) WHERE id=$1",
    [f.id, JSON.stringify(binding)],
  );
  await enqueueCourseVolumeDeadlines();
  const kept = (await getComputeVolumeById(f.id))!;
  expect(kept.desired_state).not.toBe("deleted");
  expect(kept.deleted_at).toBeFalsy();
  const { rows } = await getPool().query(
    "SELECT 1 FROM compute_resource_work WHERE resource_id=$1 AND action='delete_volume'",
    [f.id],
  );
  expect(rows).toEqual([]);
});

// Until the storage cushion ships, CoCalc pays for a kept course volume's
// storage after the course storage deadline: the course's payer is charged
// only up to that deadline, nobody else is charged instead (not the student
// who owns it), and the disk is kept.
it("past the course storage deadline the payer's charge stops (an interval spanning it is cut there), no one else is charged, and the disk is kept", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  const hour = 3600_000;
  const now = Date.now();
  const startedAt = new Date(now - 5 * hour).toISOString();
  const stopAt = new Date(now - 3 * hour).toISOString();
  const storageDeleteAt = new Date(now - 1 * hour).toISOString();
  const volume = (await getComputeVolumeById(f.id))!;
  const binding = courseVolumeBinding(volume);
  const { reservation_id } = binding;
  binding.stop_at = stopAt;
  binding.authorized_until = stopAt;
  binding.storage_delete_at = storageDeleteAt;
  // the service ran from 5 h ago until the course stop 3 h ago; storage
  // continues to now, past the storage deadline 1 h ago
  await getPool().query(
    `UPDATE compute_volumes SET ready_at=$3::timestamptz,
       metadata=jsonb_set(jsonb_set(metadata,'{billing,course_funding,binding}',$2::jsonb),
         '{billing,course_funding,started_at}', to_jsonb($3::text))
      WHERE id=$1`,
    [f.id, JSON.stringify(binding), startedAt],
  );
  await getPool().query(
    `UPDATE compute_funding_reservations SET dispatched_at=$2::timestamptz,
       authorized_until=$3::timestamptz,
       pricing_snapshot=jsonb_set(jsonb_set(jsonb_set(pricing_snapshot #- '{meter}',
         '{binding,stop_at}', to_jsonb($3::text)),
         '{binding,authorized_until}', to_jsonb($3::text)),
         '{binding,storage_delete_at}', to_jsonb($4::text))
      WHERE id=$1`,
    [reservation_id, startedAt, stopAt, storageDeleteAt],
  );
  const reservation = async () =>
    (
      await getPool().query(
        "SELECT spent_usd, pricing_snapshot FROM compute_funding_reservations WHERE id=$1",
        [reservation_id],
      )
    ).rows[0];
  const charges = async (account_id: string) =>
    (
      await getPool().query(
        "SELECT COALESCE(SUM(cost),0)::numeric AS total, count(*)::int AS n FROM purchases WHERE account_id=$1 AND service <> 'credit'",
        [account_id],
      )
    ).rows[0];
  await meterCourseVolume((await getComputeVolumeById(f.id))!);
  const first = await reservation();
  // charged at most for the service and the storage up to the deadline
  // (here also capped by what the reservation authorized), never after
  const rate = Number(first.pricing_snapshot.request.storage_hourly_cost_usd);
  const runRate = Number(first.pricing_snapshot.request.hourly_cost_usd);
  expect(Number(first.spent_usd)).toBeGreaterThan(0);
  expect(Number(first.spent_usd)).toBeLessThanOrEqual(
    runRate * 2 + rate * 2 + 1e-9,
  );
  // the hour past the deadline is CoCalc's (the platform overrun), exactly
  expect(Number(first.pricing_snapshot.meter.platform_overrun_usd)).toBeCloseTo(
    rate * 1,
    4,
  );
  // later meters add nothing for the payer
  await new Promise((r) => setTimeout(r, 1500));
  await meterCourseVolume((await getComputeVolumeById(f.id))!);
  const second = await reservation();
  expect(second.spent_usd).toBe(first.spent_usd);
  // the overrun (CoCalc's) keeps accruing: its true amount, not the first one
  expect(
    Number(second.pricing_snapshot.meter.platform_overrun_usd),
  ).toBeGreaterThan(Number(first.pricing_snapshot.meter.platform_overrun_usd));
  // and it never reduces what the payer's bay may sponsor: the reservation
  // counts only what is still authorized, not CoCalc's storage cost
  const {
    rows: [exposure],
  } = await getPool().query(
    `SELECT ${FUNDING_RESERVATION_EXPOSURE_SQL} AS amount,
            authorized_usd-spent_usd-released_usd AS authorized_left
       FROM compute_funding_reservations WHERE id=$1`,
    [reservation_id],
  );
  expect(Number(exposure.amount)).toBeCloseTo(
    Number(exposure.authorized_left),
    9,
  );
  // a new admission near the bay's cap is not blocked by CoCalc's storage
  // cost, also once it grows large; an ordinary overrun still counts
  const exposureNow = async () =>
    Number(
      (
        await getPool().query(
          `SELECT COALESCE(SUM(${FUNDING_RESERVATION_EXPOSURE_SQL}),0)::text AS amount FROM compute_funding_reservations`,
        )
      ).rows[0].amount,
    );
  const admit = async (limit: number) => {
    const client = await getPool().connect();
    try {
      await assertFundingExposureAvailable(
        client,
        { limit_usd: limit.toFixed(10) } as any,
        "1.00",
      );
    } finally {
      client.release();
    }
  };
  const bumpOverrun = (storage: string, total: string) =>
    getPool().query(
      `UPDATE compute_funding_reservations SET pricing_snapshot=jsonb_set(jsonb_set(pricing_snapshot,
         '{meter,platform_storage_overrun_usd}', to_jsonb($2::text)),
         '{meter,platform_overrun_usd}', to_jsonb($3::text)) WHERE id=$1`,
      [reservation_id, storage, total],
    );
  // a cap with room for exactly one more 1.00 admission
  const limit = (await exposureNow()) + 1.5;
  await expect(admit(limit)).resolves.toBeUndefined();
  // CoCalc's storage cost grows large: still admitted
  await bumpOverrun("500.0000000000", "500.0000000000");
  await expect(admit(limit)).resolves.toBeUndefined();
  expect(
    Number(await courseStoragePastDeadlineUsd(getPool())),
  ).toBeGreaterThanOrEqual(500);
  // (control) an overrun that isn't kept course storage still counts
  await bumpOverrun("500.0000000000", "550.0000000000");
  await expect(admit(limit)).rejects.toThrow(/exposure quota/);
  await bumpOverrun("500.0000000000", "500.0000000000");
  // nobody else is charged: not the student who owns it
  expect((await charges(f.student)).n).toBe(0);
  // and the disk is kept
  await enqueueCourseVolumeDeadlines();
  const kept = (await getComputeVolumeById(f.id))!;
  expect(kept.desired_state).toBe("ready");
  expect(kept.deleted_at).toBeFalsy();
  expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
  // once its owner deletes the disk (the reservation settles), a new
  // admission near the cap is still not blocked
  await markComputeVolumeDeleteRequested(f.id, "human");
  await work(f.id, "delete_volume");
  expect(deleteProviderComputeVolume).toHaveBeenCalledTimes(1);
  expect((await getComputeVolumeById(f.id))!.deleted_at).toBeTruthy();
  await expect(admit(limit)).resolves.toBeUndefined();
  // the payer's canonical binding (the reservation's) still ends storage at
  // the deadline, and nobody else was charged meanwhile
  expect((await reservation()).pricing_snapshot.binding.storage_delete_at).toBe(
    storageDeleteAt,
  );
  expect((await charges(f.student)).n).toBe(0);
});

it("an explicit volume deletion refuses uncertain attachment deletion, then detaches a confirmed stopped VM without deleting its boot disk", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  const volume = (await getComputeVolumeById(f.id))!;
  const binding = courseVolumeBinding(volume);
  binding.stop_at = new Date(Date.now() - 1000).toISOString();
  binding.storage_delete_at = new Date(Date.now() - 500).toISOString();
  await getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,binding}',$2::jsonb) WHERE id=$1",
    [f.id, JSON.stringify(binding)],
  );
  await enqueueCourseVolumeDeadlines();
  // (the owner deletes it explicitly: deleteVolume's intent and marker)
  await markComputeVolumeDeleteRequested(f.id, "human");
  const vm = randomUUID();
  await getPool().query(
    "INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,home_volume_id,state,desired_state,stopped_at) VALUES ($1,$2,$3,$4,'stopped','stopped',NOW())",
    [vm, f.student, getConfiguredBayId(), f.id],
  );
  await updateComputeVolume(f.id, {
    attached_vm_id: vm,
    attachment_state: "unknown",
  });
  (inspectProviderComputeVolume as jest.Mock).mockResolvedValueOnce({
    size_gb: 10,
    users: ["foreign-instance"],
  });
  await expect(work(f.id, "delete_volume")).rejects.toThrow(
    /detach is not confirmed/,
  );
  expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
  await work(f.id, "delete_volume");
  expect(detachProviderComputeHomeVolume).toHaveBeenCalled();
  expect(deleteProviderComputeVolume).toHaveBeenCalledTimes(1);
  expect(
    (
      await getPool().query(
        "SELECT home_volume_id,deleted_at FROM compute_vms WHERE id=$1",
        [vm],
      )
    ).rows[0],
  ).toMatchObject({ home_volume_id: null, deleted_at: null });
  expect((await getComputeVolumeById(f.id))!.deleted_at).toBeInstanceOf(Date);
});

it("finds a late growth commitment even after deletion settled the known base reservation", async () => {
  const f = await fixture();
  await work(f.id, "provision_volume");
  await reserveCourseVolumeGrowth((await getComputeVolumeById(f.id))!, {
    operation_id: randomUUID(),
    expected_funding_version: f.epoch,
    size_gb: 20,
    rate: { hourly_cost_usd: "0.02", pricing_snapshot: { provider: "gcp" } },
  });
  await getPool().query(
    `UPDATE compute_volumes SET desired_state='deleted',deleted_at=NOW(),
    metadata=metadata #- '{billing,course_funding,growth,0,binding}' WHERE id=$1`,
    [f.id],
  );
  await meterCourseVolume((await getComputeVolumeById(f.id))!);
  expect((await getComputeVolumeById(f.id))!.billing_state).toBe("closed");
  expect(
    publicVolumeFundingStatus((await getComputeVolumeById(f.id))!),
  ).toMatchObject({
    state: "settling",
    committed_usd: undefined,
  });
  await recoverTerminalCourseVolumeFunding();
  expect(
    (await getComputeVolumeById(f.id))!.metadata.billing.course_funding
      .growth[0].binding,
  ).toBeDefined();
  const { rows } = await getPool().query(
    "SELECT state FROM compute_funding_reservations WHERE resource_id=$1",
    [f.id],
  );
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.state === "settled")).toBe(true);
});

it("cannot stop a freshly renewed volume using a stale deadline snapshot", async () => {
  const f = await fixture();
  const old = await reserveCourseVolume(f.volume);
  const binding = courseVolumeBinding(old);
  await getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,binding,authorized_until}',to_jsonb($2::text)) WHERE id=$1",
    [
      f.id,
      new Date(
        new Date(binding.authorized_until).valueOf() + 60_000,
      ).toISOString(),
    ],
  );
  await endCourseVolumeService(old);
  expect(
    (await getComputeVolumeById(f.id))!.metadata.billing.course_funding
      .service_ended_at,
  ).toBeUndefined();
  await expect(
    requireCourseVolumeService({ ...old, owner_account_id: randomUUID() }),
  ).rejects.toThrow(/pending or stale/);
});

describe("a volume the provider reports as still settling (pending, not failed)", () => {
  const leased = async (id: string, payload: Record<string, any> = {}) => {
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'provision_volume',$3,$4,'in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [workId, id, `provision:${id}:${workId}`, JSON.stringify(payload)],
    );
    return {
      id: workId,
      resource_kind: "volume",
      resource_id: id,
      action: "provision_volume",
      idempotency_key: `provision:${id}:${workId}`,
      payload,
      attempt: 1,
    } as any;
  };
  const HOUR = 60 * 60_000;
  const creating = () =>
    new RetryableComputeWorkError(
      "a Hyperstack volume is still creating",
      new Date(Date.now() + 30_000),
      null,
      { state: "creating", deadline_ms: HOUR, op: "create" },
    );
  const retryRows = async (id: string) =>
    (
      await getPool().query(
        `SELECT payload, not_before FROM compute_resource_work
          WHERE resource_id=$1 AND idempotency_key LIKE 'retry:%'`,
        [id],
      )
    ).rows;
  const retryingEvents = async (id: string) =>
    (
      await getPool().query(
        `SELECT details FROM compute_resource_events
          WHERE resource_kind='volume' AND resource_id=$1 AND status='retrying'`,
        [id],
      )
    ).rows;

  it("a pending state the provider reports is also kept as a report of the volume (provider_seen)", async () => {
    const f = await fixture("gcp");
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    const claimed = await leased(f.id);
    await runWithComputeWorkLease(
      { id: claimed.id, worker_id: "worker-1", attempt: claimed.attempt },
      async () => await processComputeWorkWithLease(claimed, "worker-1"),
    ).catch(() => {});
    expect(
      ((await getComputeVolumeById(f.id))!.metadata as any).provider_seen,
    ).toMatchObject({ state: "creating" });
  });

  it("before its deadline: retried with backoff, the first-pending time recorded on the volume, and a retrying event recorded", async () => {
    const f = await fixture("gcp");
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    await processComputeWorkWithLease(await leased(f.id), "worker-1");
    expect((await getComputeVolumeById(f.id))!.state).not.toBe("failed");
    const [retry] = await retryRows(f.id);
    expect(retry.payload).toMatchObject({ pending_attempts: 1 });
    // (the episode's start is on the volume row, for every later action)
    expect(
      ((await getComputeVolumeById(f.id))!.metadata as any).provider_pending,
    ).toMatchObject({ state: "creating", since: expect.any(String) });
    const events = await retryingEvents(f.id);
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({
      error: expect.stringMatching(/still creating/),
      retry_at: expect.any(String),
    });
  });

  const markPending = async (
    id: string,
    since: number,
    lastSeen: number,
    op = "create",
    state = "creating",
  ) => {
    await getPool().query(
      `UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{provider_pending}',$2::jsonb,true) WHERE id=$1`,
      [
        id,
        JSON.stringify({
          state,
          op,
          since: new Date(since).toISOString(),
          last_seen: new Date(lastSeen).toISOString(),
        }),
      ],
    );
  };

  it("past its deadline since it was first pending (recorded on the volume): failed with how long it was stuck, no retry, and the course is charged nothing", async () => {
    const f = await fixture("gcp");
    const since = Date.now() - HOUR - 1000;
    await markPending(f.id, since, Date.now() - 60_000);
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    await processComputeWorkWithLease(await leased(f.id), "worker-1");
    const failed = (await getComputeVolumeById(f.id))!;
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(
      `stuck in creating since ${new Date(since).toISOString()}`,
    );
    // (the provider reported it: no admin settlement is offered)
    expect(failed.error).toMatch(
      /stay held until that volume is resolved at the provider/,
    );
    expect(failed.error).not.toMatch(/settle/);
    expect(await retryRows(f.id)).toEqual([]);
    // (it never became ready, so nothing is metered for it)
    await meterCourseVolume(failed);
    expect(
      (
        await getPool().query(
          "SELECT id FROM purchases WHERE tag LIKE 'course-compute:%' AND account_id=$1",
          [f.payer],
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("a fresh work chain after the deadline (another scan, a new action, no payload) can't restart the clock: it fails at once", async () => {
    const f = await fixture("gcp");
    await markPending(f.id, Date.now() - 2 * HOUR, Date.now() - 60_000);
    (inspectProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'reconcile_volume',$3,'{}','in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [workId, f.id, `scan:${workId}`],
    );
    await updateComputeVolume(f.id, { ready_at: new Date() } as any);
    await processComputeWorkWithLease(
      {
        id: workId,
        resource_kind: "volume",
        resource_id: f.id,
        action: "reconcile_volume",
        idempotency_key: `scan:${workId}`,
        payload: {},
        attempt: 1,
      } as any,
      "worker-1",
    );
    expect((await getComputeVolumeById(f.id))!.error).toMatch(
      /stuck in creating since/,
    );
    expect(await retryRows(f.id)).toEqual([]);
  });

  it("silence doesn't restart the clock: last seen long ago (an outage, or scans after a failure), still past the deadline, fails at once", async () => {
    const f = await fixture("gcp");
    await markPending(f.id, Date.now() - 3 * HOUR, Date.now() - 2 * HOUR);
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    await processComputeWorkWithLease(await leased(f.id), "worker-1");
    expect((await getComputeVolumeById(f.id))!.state).toBe("failed");
    expect(await retryRows(f.id)).toEqual([]);
  });

  it("(control) a different operation pending (a create after an old delete record) starts its own clock: retried", async () => {
    const f = await fixture("gcp");
    await markPending(
      f.id,
      Date.now() - 3 * HOUR,
      Date.now() - 60_000,
      "delete",
      "reserved",
    );
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    await processComputeWorkWithLease(await leased(f.id), "worker-1");
    expect((await getComputeVolumeById(f.id))!.state).not.toBe("failed");
    expect(await retryRows(f.id)).toHaveLength(1);
  });

  it("(control) a delete pending for 2 hours is still retried: its deadline is 24 hours", async () => {
    const f = await fixture("gcp");
    await markPending(
      f.id,
      Date.now() - 2 * HOUR,
      Date.now() - 60_000,
      "delete",
      "reserved",
    );
    await markComputeVolumeDeleteRequested(f.id, "human");
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
      [f.id],
    );
    (deleteProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      new RetryableComputeWorkError(
        "a Hyperstack volume is still reserved",
        new Date(Date.now() + 30_000),
        null,
        { state: "reserved", deadline_ms: 24 * HOUR, op: "delete" },
      ),
    );
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'delete_volume',$3,'{}','in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [workId, f.id, `delete:${workId}`],
    );
    await processComputeWorkWithLease(
      {
        id: workId,
        resource_kind: "volume",
        resource_id: f.id,
        action: "delete_volume",
        idempotency_key: `delete:${workId}`,
        payload: {},
        attempt: 1,
      } as any,
      "worker-1",
    );
    expect((await getComputeVolumeById(f.id))!.state).not.toBe("failed");
    expect(await retryRows(f.id)).toHaveLength(1);
  });

  it("a provision retry that a reconcile got ahead of (the volume became available meanwhile): stays ready, no failure, no second create", async () => {
    // (a volume with no course funding, as most are)
    const owner = randomUUID();
    const id = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      owner,
    ]);
    await getPool().query(
      `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
      VALUES ($1,'plain-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid',10,10,10,'requested','ready','detached',0,NOW(),'{}')`,
      [id, owner, getConfiguredBayId()],
    );
    // 1. provision sees it still creating: a retry is queued
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      creating(),
    );
    await processComputeWorkWithLease(await leased(id), "worker-1");
    expect(await retryRows(id)).toHaveLength(1);
    // 2. the reconcile scan gets ahead of it: available, so ready
    await work(id, "reconcile_volume");
    const ready = (await getComputeVolumeById(id))!;
    expect(ready.ready_at).toBeInstanceOf(Date);
    expect((ready.metadata as any).provider_pending).toBeUndefined();
    // 3. the delayed provision retry runs: nothing changes
    await processComputeWorkWithLease(await leased(id), "worker-1");
    const after = (await getComputeVolumeById(id))!;
    expect(after.state).toBe("ready");
    expect(after.ready_at).toEqual(ready.ready_at);
    expect(ensureProviderComputeVolume).toHaveBeenCalledTimes(1);
    const failures = await getPool().query(
      `SELECT id FROM compute_resource_events
        WHERE resource_kind='volume' AND resource_id=$1 AND status='failure'`,
      [id],
    );
    expect(failures.rows).toEqual([]);
  });
  const retries = async (id: string) =>
    (
      await getPool().query(
        `SELECT state, not_before FROM compute_resource_work
          WHERE resource_id=$1 AND idempotency_key LIKE 'retry:%'`,
        [id],
      )
    ).rows;

  it("stays pending: not marked failed, its error unchanged, and the work is queued again for later", async () => {
    const f = await fixture("gcp");
    const before = (await getComputeVolumeById(f.id))!;
    const retryAt = new Date(Date.now() + 30_000);
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      new RetryableComputeWorkError("still creating", retryAt, null),
    );
    await processComputeWorkWithLease(await leased(f.id), "worker-1");
    const after = (await getComputeVolumeById(f.id))!;
    expect(after.state).not.toBe("failed");
    expect(after.error ?? null).toBe(before.error ?? null);
    const queued = await retries(f.id);
    expect(queued).toHaveLength(1);
    expect(new Date(queued[0].not_before).valueOf()).toBe(retryAt.valueOf());
  });

  it("(control) an ordinary error marks the volume failed", async () => {
    const f = await fixture("gcp");
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      new Error("provider exploded"),
    );
    await processComputeWorkWithLease(await leased(f.id), "worker-1");
    expect((await getComputeVolumeById(f.id))!.state).toBe("failed");
    expect(await retries(f.id)).toEqual([]);
  });

  it("a delete failed at its 24 h deadline, then scanned again after a long gap: still failed, the clock isn't restarted", async () => {
    const f = await fixture("gcp");
    await markPending(
      f.id,
      Date.now() - 25 * HOUR,
      Date.now() - 31 * 60_000,
      "delete",
      "reserved",
    );
    await markComputeVolumeDeleteRequested(f.id, "human");
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted', state='failed', error='stuck' WHERE id=$1",
      [f.id],
    );
    (deleteProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      new RetryableComputeWorkError(
        "a Hyperstack volume is still reserved",
        new Date(Date.now() + 30_000),
        null,
        { state: "reserved", deadline_ms: 24 * HOUR, op: "delete" },
      ),
    );
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'reconcile_volume',$3,'{}','in_progress',1,'worker-1',NOW(),NOW(),NOW())`,
      [workId, f.id, `scan:${workId}`],
    );
    await processComputeWorkWithLease(
      {
        id: workId,
        resource_kind: "volume",
        resource_id: f.id,
        action: "reconcile_volume",
        idempotency_key: `scan:${workId}`,
        payload: {},
        attempt: 1,
      } as any,
      "worker-1",
    );
    const after = (await getComputeVolumeById(f.id))!;
    expect(after.state).toBe("failed");
    expect(after.error).toMatch(/stuck in reserved since/);
    expect(await retryRows(f.id)).toEqual([]);
    expect((after.metadata as any).provider_pending.since).toBe(
      new Date(
        Date.parse((after.metadata as any).provider_pending.since),
      ).toISOString(),
    );
  });

  describe("a provider's report survives unknown-outcome deferrals and later creates", () => {
    const unknown = () =>
      new RetryableComputeWorkError(
        "an earlier create has no known outcome yet",
        new Date(Date.now() + 30_000),
        null,
        {
          state: UNKNOWN_CREATE_OUTCOME_STATE,
          deadline_ms: HOUR,
          op: "create",
        },
      );
    // (a create sent: its attempt recorded as the real hook does, then lost)
    const lostCreate = async (v: any) => {
      expect(await recordComputeVolumeCreateAttempt(v.id)).toBe(true);
      throw new Error("connection reset after the create was sent");
    };
    const step = async (id: string, ensure: (v: any) => Promise<any>) => {
      (ensureProviderComputeVolume as jest.Mock).mockImplementationOnce(ensure);
      await processComputeWorkWithLease(await leased(id), "worker-1");
      expect(ensureProviderComputeVolume).toHaveBeenCalled();
      (ensureProviderComputeVolume as jest.Mock).mockClear();
    };
    const pending = async (id: string) =>
      ((await getComputeVolumeById(id))!.metadata as any).provider_pending;
    // (then: failed, the last attempt 31 min ago, nothing queued, evidence
    //  checked now, and a clean, empty provider listing)
    const settle = async (id: string) => {
      await getPool().query(
        `UPDATE compute_volumes SET state='failed', provider_disk_id=$2,
           metadata=jsonb_set(metadata,'{provider_create_attempt}',
             jsonb_build_object('op','create','at',$3::text),true)
         WHERE id=$1`,
        [
          id,
          `cocalc-vol-${id.slice(0, 8)}`,
          new Date(Date.now() - 31 * 60_000).toISOString(),
        ],
      );
      await getPool().query(
        "DELETE FROM compute_resource_work WHERE resource_id=$1 AND state IN ('queued','in_progress')",
        [id],
      );
      (providerComputeVolumeSettlementAbsent as jest.Mock).mockResolvedValue(
        true,
      );
      const v = (await getComputeVolumeById(id))!;
      return await settleNeverCreatedComputeVolume({
        volume_id: id,
        actor_account_id: randomUUID(),
        evidence: {
          provider: v.provider,
          region: `${v.region ?? ""}`,
          searched: `${v.provider_disk_id}`,
          checked_at: new Date().toISOString(),
        },
      });
    };

    it("lost create, provider reports creating, unknown deferral, lost create again: the report stays, so it can't be settled", async () => {
      const f = await fixture("gcp");
      await step(f.id, lostCreate);
      await step(f.id, async () => {
        throw creating();
      });
      const reported = await pending(f.id);
      expect(reported).toMatchObject({ state: "creating", op: "create" });
      // (an unknown outcome doesn't replace the report, nor its start)
      await step(f.id, async () => {
        throw unknown();
      });
      expect(await pending(f.id)).toMatchObject({
        state: "creating",
        since: reported.since,
      });
      // (nor does sending the next create drop it)
      await step(f.id, lostCreate);
      expect(await pending(f.id)).toMatchObject({ state: "creating" });
      await expect(settle(f.id)).rejects.toThrow(SettleNeverCreatedRefused);
      expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
    });

    const seenError = (v: any) => {
      throw new ProviderVolumeObservedError(
        `a Hyperstack volume named '${v.provider_disk_id}' already exists in state 'error', not free`,
        { state: "error", id: "456", name: v.provider_disk_id },
      );
    };
    const seen = async (id: string) =>
      ((await getComputeVolumeById(id))!.metadata as any).provider_seen;

    it("lost create, the disk then seen in state error (a plain failure), later gone from the listing: kept as reported, so it can't be settled", async () => {
      const f = await fixture("gcp");
      await step(f.id, lostCreate);
      await step(f.id, seenError);
      expect(await seen(f.id)).toMatchObject({ state: "error", id: "456" });
      // (kept through a later work's snapshot write)
      const stale = (await getComputeVolumeById(f.id))!;
      await updateComputeVolume(f.id, {
        metadata: { ...stale.metadata, provider_seen: undefined } as any,
      });
      expect(await seen(f.id)).toMatchObject({ state: "error" });
      // (the strict read now finds nothing of the name: renamed or gone)
      await expect(settle(f.id)).rejects.toThrow(SettleNeverCreatedRefused);
      expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
    });

    it("(control) lost create, never seen: settled", async () => {
      const f = await fixture("gcp");
      await step(f.id, lostCreate);
      expect(await seen(f.id)).toBeUndefined();
      await expect(settle(f.id)).resolves.toMatchObject({
        volume: { deleted_at: expect.anything() },
      });
    });

    it("a report is dropped only when the volume is ready", async () => {
      const f = await fixture("gcp");
      await step(f.id, seenError);
      expect(await seen(f.id)).toBeTruthy();
      await step(f.id, async () => ({ size_gb: 10, users: [] }));
      const ready = (await getComputeVolumeById(f.id))!;
      expect(ready.ready_at).toBeTruthy();
      expect((ready.metadata as any).provider_seen).toBeUndefined();
    });

    it("(control) with no report from the provider, the same sequence can be settled", async () => {
      const f = await fixture("gcp");
      await step(f.id, lostCreate);
      await step(f.id, async () => {
        throw unknown();
      });
      expect(await pending(f.id)).toMatchObject({
        state: UNKNOWN_CREATE_OUTCOME_STATE,
      });
      // (the next create sent ends the unknown record)
      await step(f.id, lostCreate);
      expect(await pending(f.id)).toBeUndefined();
      await expect(settle(f.id)).resolves.toMatchObject({
        volume: { deleted_at: expect.anything() },
      });
    });
  });
});

describe("other writers never disturb the pending record or the provider's", () => {
  const plainVolume = async () => {
    const owner = randomUUID();
    const id = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      owner,
    ]);
    await getPool().query(
      `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
      VALUES ($1,'plain-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid',10,10,10,'provisioning','ready','detached',0,NOW(),
      '{"billing":{"rate":{"hourly_cost_usd":"0.01"}}}')`,
      [id, owner, getConfiguredBayId()],
    );
    return id;
  };
  const marker = {
    state: "creating",
    op: "create",
    since: "2026-12-20T00:00:00.000Z",
    last_seen: "2026-12-20T00:01:00.000Z",
  };
  // (the owner's lane isn't allowed, so the sweep records the volume as
  //  unfunded; set on the mocked module, removed after each test)
  const admission = () =>
    jest.requireMock("@cocalc/server/project-host/admission") as any;
  const unfunded = (snapshot: () => Promise<any> = async () => ({})) => {
    admission().getDedicatedHostPolicySnapshotForAccount = snapshot;
    admission().applyDedicatedHostFundingModeOverride = (s: any) => s;
    admission().selectDedicatedHostFundingLane = () => "none";
  };
  afterEach(() => {
    delete admission().getDedicatedHostPolicySnapshotForAccount;
    delete admission().applyDedicatedHostFundingModeOverride;
    delete admission().selectDedicatedHostFundingLane;
  });

  it("an unfunded-volume sweep writes only its enforcement state: the pending record stays", async () => {
    const id = await plainVolume();
    await setComputeVolumeProviderPending(id, marker, { onlyIfNotReady: true });
    unfunded();
    await enforceComputeVolumeFunding();
    const v = (await getComputeVolumeById(id))!;
    expect((v.metadata as any).provider_pending).toEqual(marker);
    expect((v.metadata as any).billing.enforcement.state).toBe("unfunded");
  });

  it("a sweep that read the volume before it became ready leaves it ready, with the provider's record and no pending record", async () => {
    const id = await plainVolume();
    await setComputeVolumeProviderPending(id, marker, { onlyIfNotReady: true });
    let release!: () => void;
    const paused = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atPolicy = new Promise<void>((r) => (reached = r));
    unfunded(async () => {
      reached();
      await paused;
      return {};
    });
    const sweep = enforceComputeVolumeFunding();
    await atPolicy;
    // meanwhile the volume becomes ready (as reconcile records it)
    const v = (await getComputeVolumeById(id))!;
    await updateComputeVolume(id, {
      state: "ready",
      ready_at: new Date(),
      metadata: { ...(v.metadata ?? {}), provider: { id: "91", size_gb: 10 } },
    } as any);
    await clearComputeVolumeProviderPending(id);
    release();
    await sweep;
    const after = (await getComputeVolumeById(id))!;
    expect(after.state).toBe("ready");
    expect((after.metadata as any).provider).toMatchObject({ id: "91" });
    expect((after.metadata as any).provider_pending).toBeUndefined();
  });

  it("a whole-metadata write from an old snapshot neither erases nor brings back the pending record", async () => {
    const id = await plainVolume();
    const old = (await getComputeVolumeById(id))!;
    await setComputeVolumeProviderPending(id, marker, { onlyIfNotReady: true });
    await updateComputeVolume(id, { metadata: old.metadata });
    expect(
      ((await getComputeVolumeById(id))!.metadata as any).provider_pending,
    ).toEqual(marker);
    const withRecord = (await getComputeVolumeById(id))!;
    await clearComputeVolumeProviderPending(id);
    await updateComputeVolume(id, { metadata: withRecord.metadata });
    expect(
      ((await getComputeVolumeById(id))!.metadata as any).provider_pending,
    ).toBeUndefined();
  });

  it("a create's pending record is never written on a volume that is ready", async () => {
    const id = await plainVolume();
    await updateComputeVolume(id, { ready_at: new Date() } as any);
    expect(
      await setComputeVolumeProviderPending(id, marker, {
        onlyIfNotReady: true,
      }),
    ).toBe(false);
    expect(
      ((await getComputeVolumeById(id))!.metadata as any).provider_pending,
    ).toBeUndefined();
  });
});

async function expectPoolCloses(f: any) {
  const {
    rows: [pool],
  } = await getPool().query(
    "SELECT reserved_usd FROM compute_funding_pools WHERE id=$1",
    [f.source.pool_id],
  );
  expect(Number(pool.reserved_usd)).toBe(0);
  await getPool().query(
    "UPDATE compute_funding_pools SET state='closing' WHERE id=$1",
    [f.source.pool_id],
  );
  expect(
    await withFundingAccountTransaction(f.payer, (db) =>
      finalizeClosingCourseFundingPoolInTransaction(db, {
        payer_account_id: f.payer,
        pool_id: f.source.pool_id,
        operation_id: randomUUID(),
        home_bay_by_account_id: {
          [f.payer]: getConfiguredBayId(),
          [f.student]: getConfiguredBayId(),
        },
      }),
    ),
  ).toBe(true);
}

describe("an admin settles a failed volume that never became ready and that the provider never reported", () => {
  // (the settlement's own provider lookup finds nothing, unless a test says
  //  otherwise)
  beforeEach(() => {
    (inspectProviderComputeVolume as jest.Mock).mockResolvedValue(undefined);
    // (the settlement's strict provider read: absent, unless a test says so)
    (providerComputeVolumeSettlementAbsent as jest.Mock).mockResolvedValue(
      true,
    );
  });
  const evidence = (v: any, extra: any = {}) => ({
    provider: v.provider,
    region: v.region,
    searched: v.provider_disk_id,
    checked_at: new Date().toISOString(),
    ...extra,
  });
  // a course volume whose create failed outright (no provider report)
  const failedCreate = async () => {
    const f = await fixture("gcp");
    (ensureProviderComputeVolume as jest.Mock).mockRejectedValueOnce(
      new Error("provider exploded"),
    );
    await expect(work(f.id, "provision_volume")).rejects.toThrow();
    await getPool().query(
      "UPDATE compute_volumes SET state='failed', provider_disk_id=$2 WHERE id=$1",
      [f.id, `cocalc-vol-${f.id.slice(0, 8)}`],
    );
    return { f, v: (await getComputeVolumeById(f.id))! };
  };
  const setMeta = async (id: string, key: string, value: any) =>
    await getPool().query(
      `UPDATE compute_volumes SET metadata=jsonb_set(metadata,ARRAY[$2],$3::jsonb,true) WHERE id=$1`,
      [id, key, JSON.stringify(value)],
    );

  it("its course reservation is released (nothing charged), the pool can close, and the audit records the evidence", async () => {
    const { f, v } = await failedCreate();
    const admin = randomUUID();
    const { volume: settled, billing_closed } =
      await settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: admin,
        evidence: evidence(v, { note: "console search, no match" }),
      });
    expect(settled.deleted_at).toBeTruthy();
    expect(billing_closed).toBe(true);
    const {
      rows: [reservation],
    } = await getPool().query(
      "SELECT state,spent_usd,released_usd FROM compute_funding_reservations WHERE resource_id=$1",
      [f.id],
    );
    expect(reservation.state).toBe("settled");
    expect(Number(reservation.spent_usd)).toBe(0);
    expect(Number(reservation.released_usd)).toBeGreaterThan(0);
    const {
      rows: [pool],
    } = await getPool().query(
      "SELECT reserved_usd FROM compute_funding_pools WHERE id=$1",
      [f.source.pool_id],
    );
    expect(Number(pool.reserved_usd)).toBe(0);
    await getPool().query(
      "UPDATE compute_funding_pools SET state='closing' WHERE id=$1",
      [f.source.pool_id],
    );
    expect(
      await withFundingAccountTransaction(f.payer, (db) =>
        finalizeClosingCourseFundingPoolInTransaction(db, {
          payer_account_id: f.payer,
          pool_id: f.source.pool_id,
          operation_id: randomUUID(),
          home_bay_by_account_id: {
            [f.payer]: getConfiguredBayId(),
            [f.student]: getConfiguredBayId(),
          },
        }),
      ),
    ).toBe(true);
    const events = await getPool().query(
      `SELECT actor_account_id, details FROM compute_resource_events
        WHERE resource_kind='volume' AND resource_id=$1 AND action='settle_never_created'`,
      [f.id],
    );
    expect(events.rows).toEqual([
      {
        actor_account_id: admin,
        details: {
          evidence: expect.objectContaining({
            provider: v.provider,
            region: v.region,
            searched: v.provider_disk_id,
            note: "console search, no match",
          }),
          provider_lookup: {
            result: "no match",
            provider: v.provider,
            region: v.region,
            name: v.provider_disk_id,
          },
          provider_create_attempt: null,
          provider_pending: null,
          provider_seen: null,
          provider: null,
        },
      },
    ]);
  });

  it.each([
    [
      "a pending create the provider reported (creating)",
      (id: string) =>
        setMeta(id, "provider_pending", {
          state: "creating",
          op: "create",
          since: new Date().toISOString(),
          last_seen: new Date().toISOString(),
        }),
    ],
    [
      "a delete that failed after 25 h reserved",
      (id: string) =>
        setMeta(id, "provider_pending", {
          state: "reserved",
          op: "delete",
          since: new Date(Date.now() - 25 * 3_600_000).toISOString(),
          last_seen: new Date().toISOString(),
        }),
    ],
    [
      "a recorded provider id",
      (id: string) => setMeta(id, "provider", { id: "91", size_gb: 10 }),
    ],
    [
      "a provider record without an id",
      (id: string) => setMeta(id, "provider", { status: "creating" }),
    ],
    [
      "a create attempted within its unknown-outcome window",
      (id: string) =>
        setMeta(id, "provider_create_attempt", {
          op: "create",
          at: new Date(Date.now() - 60_000).toISOString(),
        }),
    ],
    [
      "no provider name",
      (id: string) =>
        getPool().query(
          "UPDATE compute_volumes SET provider_disk_id=NULL WHERE id=$1",
          [id],
        ),
    ],
    [
      "work queued for it",
      (id: string) =>
        getPool().query(
          `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,created_at,updated_at)
           VALUES ($1,'volume',$2,'reconcile_volume',$3,'{}','queued',NOW(),NOW())`,
          [randomUUID(), id, `q:${id}`],
        ),
    ],
  ])("refused with %s: nothing changes", async (_what, add) => {
    const { f, v } = await failedCreate();
    await add(f.id);
    await expect(
      settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v),
      }),
    ).rejects.toThrow(
      /can be settled this way|no provider name|no known outcome/,
    );
    const after = (await getComputeVolumeById(f.id))!;
    expect(after.deleted_at).toBeFalsy();
    expect(after.state).toBe("failed");
  });

  it("evidence checked before the last create attempt's outcome was known: refused", async () => {
    const { f, v } = await failedCreate();
    // (attempted 40 min ago: known after 10 min ago; checked 35 min ago)
    await setMeta(f.id, "provider_create_attempt", {
      op: "create",
      at: new Date(Date.now() - 40 * 60_000).toISOString(),
    });
    await expect(
      settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v, {
          checked_at: new Date(Date.now() - 35 * 60_000).toISOString(),
        }),
      }),
    ).rejects.toThrow("checked_at must be after");
    expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
  });

  describe("the window's edge belongs to the window", () => {
    // (attempted at a fixed time; its outcome is known only AFTER
    //  attempt + CREATE_OUTCOME_UNKNOWN_MS, not at that instant)
    const attempt = Date.now() - 60 * 60_000;
    const knownAfter = attempt + CREATE_OUTCOME_UNKNOWN_MS;
    afterEach(() => jest.restoreAllMocks());

    it("a request at exactly the end of the window: refused", async () => {
      const { f, v } = await failedCreate();
      await setMeta(f.id, "provider_create_attempt", {
        op: "create",
        at: new Date(attempt).toISOString(),
      });
      jest.spyOn(Date, "now").mockReturnValue(knownAfter);
      await expect(
        settleNeverCreatedComputeVolume({
          volume_id: f.id,
          actor_account_id: randomUUID(),
          evidence: evidence(v, {
            checked_at: new Date(knownAfter).toISOString(),
          }),
        }),
      ).rejects.toThrow("no known outcome");
      jest.restoreAllMocks();
      expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
    });

    it("evidence checked at exactly the end of the window: refused", async () => {
      const { f, v } = await failedCreate();
      await setMeta(f.id, "provider_create_attempt", {
        op: "create",
        at: new Date(attempt).toISOString(),
      });
      await expect(
        settleNeverCreatedComputeVolume({
          volume_id: f.id,
          actor_account_id: randomUUID(),
          evidence: evidence(v, {
            checked_at: new Date(knownAfter).toISOString(),
          }),
        }),
      ).rejects.toThrow("checked_at must be after");
      expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
    });

    it("(control) evidence checked 1 ms after the window, requested after it: settled", async () => {
      const { f, v } = await failedCreate();
      await setMeta(f.id, "provider_create_attempt", {
        op: "create",
        at: new Date(attempt).toISOString(),
      });
      await settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v, {
          checked_at: new Date(knownAfter + 1).toISOString(),
        }),
      });
      expect((await getComputeVolumeById(f.id))!.deleted_at).toBeTruthy();
    });
  });

  it("(control) the attempt's window over, evidence checked after it, the provider read finds nothing: settled", async () => {
    const { f, v } = await failedCreate();
    await setMeta(f.id, "provider_create_attempt", {
      op: "create",
      at: new Date(Date.now() - 40 * 60_000).toISOString(),
    });
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    expect((await getComputeVolumeById(f.id))!.deleted_at).toBeTruthy();
  });

  it("a stale whole-metadata write (e.g. a funding mode switch from an old snapshot) can't erase the create-attempt record", async () => {
    const { f, v } = await failedCreate();
    const old = (await getComputeVolumeById(f.id))!;
    await setMeta(f.id, "provider_create_attempt", {
      op: "create",
      at: new Date().toISOString(),
    });
    await updateComputeVolume(f.id, {
      metadata: {
        ...old.metadata,
        billing: { ...old.metadata.billing, pending_funding_mode: null },
      },
    });
    expect(
      ((await getComputeVolumeById(f.id))!.metadata as any)
        .provider_create_attempt,
    ).toBeTruthy();
    await expect(
      settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v),
      }),
    ).rejects.toThrow("no known outcome");
  });

  it.each([
    ["finds a volume of its name", () => Promise.resolve(false)],
    ["is ambiguous or fails", () => Promise.reject(new Error("503"))],
  ])(
    "the settlement's strict provider read %s: refused",
    async (_what, read) => {
      const { f, v } = await failedCreate();
      (
        providerComputeVolumeSettlementAbsent as jest.Mock
      ).mockImplementationOnce(read);
      await expect(
        settleNeverCreatedComputeVolume({
          volume_id: f.id,
          actor_account_id: randomUUID(),
          evidence: evidence(v),
        }),
      ).rejects.toThrow(/has a volume for it|couldn't confirm/);
      expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
    },
  );

  it("an audit event that can't be written: nothing is settled (one transaction), and it isn't reported as a refusal", async () => {
    const { f, v } = await failedCreate();
    await getPool()
      .query(`CREATE OR REPLACE FUNCTION fail_settle_event() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'settle_never_created' THEN
          RAISE EXCEPTION 'event store unavailable';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await getPool().query(
      "CREATE TRIGGER fail_settle_event BEFORE INSERT ON compute_resource_events FOR EACH ROW EXECUTE FUNCTION fail_settle_event()",
    );
    try {
      const err = await settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v),
      }).catch((e) => e);
      expect(`${err}`).toMatch("event store unavailable");
      expect(err).not.toBeInstanceOf(SettleNeverCreatedRefused);
    } finally {
      await getPool().query(
        "DROP TRIGGER fail_settle_event ON compute_resource_events",
      );
    }
    const after = (await getComputeVolumeById(f.id))!;
    expect(after.deleted_at).toBeFalsy();
    expect(after.state).toBe("failed");
    // (so it can still be settled)
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    expect((await getComputeVolumeById(f.id))!.deleted_at).toBeTruthy();
  });

  it("settled but interrupted before its funding settled: the course recovery sweep releases the reservation, and the pool can close", async () => {
    const { f, v } = await failedCreate();
    const { billing_closed } = await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
      closeBilling: false, // (as a crash right after the commit)
    });
    expect(billing_closed).toBe(false);
    const state = async () =>
      (
        await getPool().query(
          "SELECT state FROM compute_funding_reservations WHERE resource_id=$1",
          [f.id],
        )
      ).rows.map((r) => r.state);
    expect(await state()).not.toContain("settled");
    await recoverTerminalCourseVolumeFunding();
    expect(await state()).toEqual(["settled"]);
    await expectPoolCloses(f);
  });

  it("a reservation made late, from a snapshot read before the settlement: kept, then released by the course recovery sweep", async () => {
    // (a course volume whose create failed before anything was reserved)
    const f = await fixture("gcp");
    await getPool().query(
      "UPDATE compute_volumes SET state='failed', provider_disk_id=$2 WHERE id=$1",
      [f.id, `cocalc-vol-${f.id.slice(0, 8)}`],
    );
    const stale = (await getComputeVolumeById(f.id))!;
    expect(
      (stale.metadata as any).billing.course_funding.binding,
    ).toBeUndefined();
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(stale),
    });
    // the worker that read the row before the settlement reserves now
    await reserveCourseVolume(stale);
    const bound = (await getComputeVolumeById(f.id))!;
    expect(bound.deleted_at).toBeTruthy();
    expect((bound.metadata as any).billing.course_funding.binding).toBeTruthy();
    await recoverTerminalCourseVolumeFunding();
    const { rows } = await getPool().query(
      "SELECT state, spent_usd FROM compute_funding_reservations WHERE resource_id=$1",
      [f.id],
    );
    expect(rows.map((r) => r.state)).toEqual(["settled"]);
    expect(Number(rows[0].spent_usd)).toBe(0);
    await expectPoolCloses(f);
  });

  it("a resize read before the settlement (paused in the provider read, size below desired): nothing is resized, it stays deleted", async () => {
    const owner = randomUUID();
    const id = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      owner,
    ]);
    await getPool().query(
      `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,provider_disk_id,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
      VALUES ($1,'plain-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid','cocalc-vol-grow',50,60,50,'failed','ready','detached',0,NOW(),'{}')`,
      [id, owner, getConfiguredBayId()],
    );
    const v = (await getComputeVolumeById(id))!;
    let resume!: () => void;
    const paused = new Promise<void>((r) => (resume = r));
    let reached!: () => void;
    const inInspect = new Promise<void>((r) => (reached = r));
    (inspectProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async () => {
        reached();
        await paused;
        return { size_gb: 50, users: [] };
      },
    );
    (resizeProviderComputeVolume as jest.Mock).mockClear();
    const running = work(id, "reconcile_volume").catch((e) => e);
    await inInspect;
    await settleNeverCreatedComputeVolume({
      volume_id: id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    resume();
    await running;
    const after = (await getComputeVolumeById(id))!;
    expect(after.state).toBe("deleted");
    expect(after.ready_at).toBeFalsy();
    expect(resizeProviderComputeVolume).not.toHaveBeenCalled();
  });

  it("a delete from a snapshot read before the settlement: the provider isn't called, it stays deleted", async () => {
    const { f, v } = await failedCreate();
    const stale = { ...v, desired_state: "deleted" } as any;
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    (deleteProviderComputeVolume as jest.Mock).mockClear();
    await volumeWorkForTests.deleteVolume(stale);
    expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
    const after = (await getComputeVolumeById(f.id))!;
    expect(after.state).toBe("deleted");
  });

  it("a settled volume's queued delete work only closes billing: zero provider calls", async () => {
    const { f, v } = await failedCreate();
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    (deleteProviderComputeVolume as jest.Mock).mockClear();
    (inspectProviderComputeVolume as jest.Mock).mockClear();
    await work(f.id, "delete_volume");
    expect(deleteProviderComputeVolume).not.toHaveBeenCalled();
    expect(inspectProviderComputeVolume).not.toHaveBeenCalled();
  });

  it("a provider switched off after the settlement: the turned-off failure isn't written on the deleted row", async () => {
    const { f, v } = await failedCreate();
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    await volumeWorkForTests.failVolumeForProviderTurnedOff(v);
    expect((await getComputeVolumeById(f.id))!.state).toBe("deleted");
  });

  it.each([
    ["another region", { region: "elsewhere" }],
    ["another name searched", { searched: "cocalc-vol-other" }],
    ["another provider", { provider: "nebius" }],
    [
      "an old check",
      { checked_at: new Date(Date.now() - 8 * 86_400_000).toISOString() },
    ],
    ["no check time", { checked_at: "" }],
  ])("refused with incomplete evidence (%s)", async (_what, bad) => {
    const { f, v } = await failedCreate();
    await expect(
      settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v, bad),
      }),
    ).rejects.toThrow("the evidence is incomplete");
    expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
  });

  it("work running for it when it is settled (paused inside the provider read, settled, then resumed): nothing is provisioned, it stays deleted", async () => {
    // (a plain volume, as most are: failed, never ready, detached, no record)
    const owner = randomUUID();
    const id = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      owner,
    ]);
    await getPool().query(
      `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,provider_disk_id,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
      VALUES ($1,'plain-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid','cocalc-vol-plain',10,10,10,'failed','ready','detached',0,NOW(),'{}')`,
      [id, owner, getConfiguredBayId()],
    );
    const v = (await getComputeVolumeById(id))!;
    let resume!: () => void;
    const paused = new Promise<void>((r) => (resume = r));
    let reached!: () => void;
    const inInspect = new Promise<void>((r) => (reached = r));
    (inspectProviderComputeVolume as jest.Mock).mockImplementationOnce(
      async () => {
        reached();
        await paused;
        return undefined; // (no disk found: it would provision)
      },
    );
    (ensureProviderComputeVolume as jest.Mock).mockClear();
    const running = work(id, "reconcile_volume").catch((e) => e);
    await inInspect;
    await settleNeverCreatedComputeVolume({
      volume_id: id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    resume();
    await running;
    const after = (await getComputeVolumeById(id))!;
    expect(after.deleted_at).toBeTruthy();
    expect(after.state).toBe("deleted");
    expect(after.ready_at).toBeFalsy();
    expect(ensureProviderComputeVolume).not.toHaveBeenCalled();
    const ready = await getPool().query(
      `SELECT id FROM compute_resource_events
        WHERE resource_kind='volume' AND resource_id=$1 AND action='ready'`,
      [id],
    );
    expect(ready.rows).toEqual([]);
  });

  it("(reverse order) work that began provisioning first: the settlement is refused", async () => {
    const { f, v } = await failedCreate();
    await getPool().query(
      "UPDATE compute_volumes SET state='provisioning' WHERE id=$1",
      [f.id],
    );
    await expect(
      settleNeverCreatedComputeVolume({
        volume_id: f.id,
        actor_account_id: randomUUID(),
        evidence: evidence(v),
      }),
    ).rejects.toThrow("can be settled this way");
    expect((await getComputeVolumeById(f.id))!.deleted_at).toBeFalsy();
  });

  it("once settled, later work can't bring it back: provisioning, attach and failure writes are fenced", async () => {
    const { f, v } = await failedCreate();
    await settleNeverCreatedComputeVolume({
      volume_id: f.id,
      actor_account_id: randomUUID(),
      evidence: evidence(v),
    });
    expect(
      await updateComputeVolume(
        f.id,
        { state: "provisioning", error: null },
        { fence: "live" },
      ),
    ).toBeUndefined();
    expect(
      await updateComputeVolume(
        f.id,
        { attachment_state: "attached" },
        { fence: "live" },
      ),
    ).toBeUndefined();
    expect(
      await updateComputeVolume(
        f.id,
        { state: "failed", error: "late" },
        { fence: "not-deleted" },
      ),
    ).toBeUndefined();
    const after = (await getComputeVolumeById(f.id))!;
    expect(after.state).toBe("deleted");
    expect(after.attachment_state).not.toBe("attached");
  });

  it("(control) a volume being deleted refuses provisioning and attach writes too", async () => {
    const { f } = await failedCreate();
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
      [f.id],
    );
    expect(
      await updateComputeVolume(
        f.id,
        { state: "provisioning" },
        { fence: "live" },
      ),
    ).toBeUndefined();
  });
});

describe("a stale work attempt can't touch the pending record", () => {
  it("after its lease is reclaimed, it neither sets nor clears the record", async () => {
    const f = await fixture("gcp");
    const workId = randomUUID();
    // (the work was reclaimed: now held by another worker, attempt 2)
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'provision_volume',$3,'{}','in_progress',2,'worker-new',NOW(),NOW(),NOW())`,
      [workId, f.id, `stale:${workId}`],
    );
    const deleteMarker = {
      state: "reserved",
      op: "delete",
      since: new Date().toISOString(),
      last_seen: new Date().toISOString(),
    };
    await setComputeVolumeProviderPending(f.id, deleteMarker, {
      onlyIfNotReady: false,
    });
    const stale = { id: workId, worker_id: "worker-old", attempt: 1 };
    const wrote = await runWithComputeWorkLease(stale, async () =>
      setComputeVolumeProviderPending(
        f.id,
        { ...deleteMarker, op: "create", state: "creating" },
        { onlyIfNotReady: true },
      ),
    );
    expect(wrote).toBe(false);
    await runWithComputeWorkLease(stale, async () =>
      clearComputeVolumeProviderPending(f.id),
    );
    expect(
      ((await getComputeVolumeById(f.id))!.metadata as any).provider_pending,
    ).toEqual(deleteMarker);
  });
});

describe("a create's attempt record, written before the provider is asked", () => {
  const plain = async (extra = "") => {
    const owner = randomUUID();
    const id = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      owner,
    ]);
    await getPool().query(
      `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,provider_disk_id,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
      VALUES ($1,'plain-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid','cocalc-vol-a',10,10,10,'provisioning','ready','detached',0,NOW(),'{}')`,
      [id, owner, getConfiguredBayId()],
    );
    if (extra) await getPool().query(extra, [id]);
    return id;
  };

  it("(control) written on a live volume", async () => {
    const id = await plain();
    expect(await recordComputeVolumeCreateAttempt(id)).toBe(true);
    expect(
      ((await getComputeVolumeById(id))!.metadata as any)
        .provider_create_attempt,
    ).toMatchObject({ op: "create" });
  });

  it("(control) written on a live volume with no desired state recorded", async () => {
    const id = await plain(
      "UPDATE compute_volumes SET desired_state=NULL WHERE id=$1",
    );
    expect(await recordComputeVolumeCreateAttempt(id)).toBe(true);
  });

  it("ends a deferral's pending record (an earlier create with no known outcome), and only that", async () => {
    const marker = (state: string, op = "create") =>
      JSON.stringify({
        state,
        since: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        op,
      });
    // (the same state under another operation isn't a create's deferral)
    const otherOp = await plain();
    await getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_build_object('provider_pending',$2::jsonb) WHERE id=$1",
      [otherOp, marker(UNKNOWN_CREATE_OUTCOME_STATE, "delete")],
    );
    expect(await recordComputeVolumeCreateAttempt(otherOp)).toBe(true);
    expect(
      ((await getComputeVolumeById(otherOp))!.metadata as any).provider_pending
        ?.op,
    ).toBe("delete");
    const deferred = await plain();
    await getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_build_object('provider_pending',$2::jsonb) WHERE id=$1",
      [deferred, marker(UNKNOWN_CREATE_OUTCOME_STATE)],
    );
    expect(await recordComputeVolumeCreateAttempt(deferred)).toBe(true);
    const after = (await getComputeVolumeById(deferred))!.metadata as any;
    expect(after.provider_pending).toBeUndefined();
    expect(after.provider_create_attempt).toMatchObject({ op: "create" });
    // (a provider-reported pending state is the provider's to resolve)
    const creating = await plain();
    await getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_build_object('provider_pending',$2::jsonb) WHERE id=$1",
      [creating, marker("creating")],
    );
    expect(await recordComputeVolumeCreateAttempt(creating)).toBe(true);
    expect(
      ((await getComputeVolumeById(creating))!.metadata as any).provider_pending
        ?.state,
    ).toBe("creating");
  });

  it.each([
    [
      "deleted",
      "UPDATE compute_volumes SET deleted_at=NOW(), state='deleted' WHERE id=$1",
    ],
    [
      "being deleted",
      "UPDATE compute_volumes SET desired_state='deleted' WHERE id=$1",
    ],
  ])(
    "not written on a volume %s: false (the create must not be sent)",
    async (_what, sql) => {
      const id = await plain(sql);
      expect(await recordComputeVolumeCreateAttempt(id)).toBe(false);
    },
  );

  it("not written by work whose lease was reclaimed: false", async () => {
    const id = await plain();
    const workId = randomUUID();
    await getPool().query(
      `INSERT INTO compute_resource_work
        (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,locked_by,locked_at,created_at,updated_at)
       VALUES ($1,'volume',$2,'provision_volume',$3,'{}','in_progress',2,'worker-new',NOW(),NOW(),NOW())`,
      [workId, id, `reclaimed:${workId}`],
    );
    expect(
      await runWithComputeWorkLease(
        { id: workId, worker_id: "worker-old", attempt: 1 },
        async () => recordComputeVolumeCreateAttempt(id),
      ),
    ).toBe(false);
  });
});

describe("site-funded usage is recorded only while a volume exists", () => {
  // a site-funded volume never ready, whose funding was switched to the site
  // 600 s ago (billing_updated_at then)
  const siteVolume = async () => {
    const owner = randomUUID();
    const id = randomUUID();
    await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
      owner,
    ]);
    await getPool().query(
      `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,provider_disk_id,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,
      billing_state,billing_updated_at,metadata)
      VALUES ($1,'site-home',$2,$3,'gcp','us-central1','us-central1-a','home','site-funded','cocalc-vol-site',10,10,10,'failed','ready','detached',0,NOW(),
      'transitioning', NOW() - interval '600 seconds',
      '{"billing":{"funding_mode":"site-funded","rate":{"hourly_cost_usd":"0.36","pricing_snapshot":{"version":1,"components":[]}}}}')`,
      [id, owner, getConfiguredBayId()],
    );
    return id;
  };
  const usage = async (id: string) =>
    (
      await getPool().query(
        "SELECT quantity FROM compute_site_funded_usage WHERE resource_id=$1",
        [id],
      )
    ).rows.map((r) => Number(r.quantity));

  it("a volume never ready, deleted: no site usage at all", async () => {
    const id = await siteVolume();
    await getPool().query(
      "UPDATE compute_volumes SET desired_state='deleted', metadata=jsonb_set(metadata,'{delete_requested_by}','\"human\"') WHERE id=$1",
      [id],
    );
    await work(id, "delete_volume");
    expect((await getComputeVolumeById(id))!.deleted_at).toBeTruthy();
    expect(await usage(id)).toEqual([]);
  });

  it("a volume provisioned 600 s after its switch to site funding: nothing from before it was ready", async () => {
    const id = await siteVolume();
    await getPool().query(
      "UPDATE compute_volumes SET state='requested' WHERE id=$1",
      [id],
    );
    await work(id, "provision_volume");
    expect((await getComputeVolumeById(id))!.ready_at).toBeTruthy();
    for (const seconds of await usage(id)) expect(seconds).toBeLessThan(5);
  });

  it("a volume deleted 100 s ago: usage ends at the deletion, once, however often its delete work runs", async () => {
    // ready 500 s ago, billed through 600 s ago, deleted 100 s ago: the site
    // paid for 400 s (ready to deleted), not 500 s (ready to now)
    const id = await siteVolume();
    await getPool().query(
      `UPDATE compute_volumes SET state='deleted', desired_state='deleted', billing_state='active',
       ready_at=NOW() - interval '500 seconds', deleted_at=NOW() - interval '100 seconds',
       metadata=jsonb_set(metadata,'{delete_requested_by}','"human"') WHERE id=$1`,
      [id],
    );
    const deletedAt = (await getComputeVolumeById(id))!.deleted_at!;
    for (let run = 0; run < 2; run++) {
      await work(id, "delete_volume");
      const row = (await getComputeVolumeById(id))!;
      expect(row.billing_state).toBe("closed");
      expect(new Date(row.billing_updated_at!).valueOf()).toBe(
        new Date(deletedAt).valueOf(),
      );
      const recorded = await usage(id);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toBeCloseTo(400, 0);
    }
  });
});
