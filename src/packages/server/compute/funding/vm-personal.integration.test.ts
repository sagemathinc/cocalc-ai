/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { SCHEMA } from "@cocalc/util/schema";
import { syncTableSchemaColumnInvariants } from "@cocalc/database/postgres/schema/column-invariants";
import getPool, { getClient } from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById, updateComputeInstance } from "../db";
import { withFundingAccountTransaction } from "./backing";
import { createCourseFundingPoolInTransaction } from "./pools";
import {
  reserveComputeVmFundingLocal,
  checkComputeVmFundingLocal,
} from "./vm-reservations";
import {
  meterCourseVm,
  meterCourseVmEgress,
  enforceCourseVmFunding,
  requireCourseVmService,
  courseVmBinding,
  enqueueCourseFundingDeadlines,
  payerApi,
  publicVmFundingStatus,
} from "./vm-funding";
import { getComputeVmFallbackDecisionLocal } from "./vm-fallback-reason";
import {
  previewVmPersonalFunding,
  getVmPersonalFunding,
  clearVmPersonalFunding,
  initVmPersonalFundingApprovalHandler,
  reviewPersonalVmFundingOnBay,
  switchVmPersonalFunding,
  processVmPersonalFundingHandoffs,
} from "./vm-personal";
import {
  endPersonalVmFunding,
  endPersonalVolumeFunding,
} from "./personal-stopped";
import {
  enforceComputeVmFunding,
  enforceComputeVolumeFunding,
  closeDeletedComputeVmBilling,
  closeDeletedComputeVolumeBilling,
  handleComputeWork,
} from "../worker";
import { setPolicy } from "./__tests__/policy-source";
import {
  prepareCourseVmRestart,
  releaseAbandonedCourseRestarts,
} from "./vm-restart";
import { restartClock } from "./restart-clock";
import { requestScheduledVmState } from "../scheduled-stop";
import type { VmPersonalFundingTerms } from "@cocalc/util/compute-vm-funding";
import type { ComputeVmRow } from "../types";
import { getVmPersonalFundingApprovalHandler } from "./approval-personal";
import { listRetainedCourseStorage } from "./retained-course-storage";
import { elapse, observeRunning } from "./__tests__/elapse";
import { auditFundingSnapshot } from "./reconciliation";
import { fundingResourceFixtures } from "./__tests__/resource-fixtures";
import * as exposure from "./exposure";
import { withFundingResourceMeterLock } from "./resource-meter-lock";
import {
  previewVolumePersonalFunding,
  proposeVolumePersonalFunding,
  getVolumePersonalFunding,
  approvePersonalVolumeFunding,
  reviewPersonalVolumeFunding,
  switchVolumePersonalFunding,
  clearVolumePersonalFunding,
  closeEndedVolumePersonalConsents,
} from "./volume-personal";
import { settleComputeVmFundingLocal } from "./vm-settlement";
import { enableTestSponsorshipRollout } from "./__tests__/rollout-fixture";
import { recoverTerminalCourseVmFunding } from "./vm-worker-recovery";
import { recoverTerminalCourseVolumeFunding } from "./volume-recovery";
import { getComputeVolumeById } from "../volume-db";
import { publicComputeVmMetadata } from "../public";
import { setVolumeFundingMode } from "@cocalc/server/conat/api/compute";
import {
  reserveCourseVolumeGrowth,
  recordCourseVolumeGrowth,
} from "./volume-growth";
import {
  reserveCourseVolume,
  courseVolumeBinding,
  enqueueCourseVolumeDeadlines,
  meterCourseVolume,
  assertCourseVolumeAttachable,
  requireCourseVolumeService,
  endCourseVolumeService,
  enforceCourseVolumeFunding,
  publicVolumeFundingStatus,
} from "./volume-funding";

let mockCourseFundingOn = true;
jest.mock("@cocalc/server/project-host/admission", () =>
  require("./__tests__/policy-source").mockPolicySource(),
);
jest.mock("./approvals", () => ({
  assertFundingPayerHomeBay: async () => {},
  proposeVmPersonalFundingApproval: jest.fn(),
  proposeVolumePersonalFundingApproval: jest.fn(async () => ({
    intent_id: require("node:crypto").randomUUID(),
    approval_url: "https://approval.example/storage",
    expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  })),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({
    compute_vm_course_funding_enabled: mockCourseFundingOn,
    compute_vm_course_retention_enabled:
      "yes 00000000-0000-4000-8000-000000000001",
  }),
}));
jest.mock("@cocalc/server/bay-directory", () => ({
  resolveAccountHomeBay: async () => ({
    home_bay_id: require("@cocalc/server/bay-config").getConfiguredBayId(),
  }),
}));

const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
// PGlite does not expose independent backend lock waits in pg_stat_activity.
const postgresIt = process.env.COCALC_TEST_USE_PGLITE === "1" ? it.skip : it;
let stopRollout: (() => void) | undefined;
beforeAll(async () => {
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "personal-volume-funding-test";
  await before({ noConat: true });
  stopRollout = await enableTestSponsorshipRollout();
}, 60_000);
const fixtures = fundingResourceFixtures();
const homeFixtureIds = new Set<string>();
afterEach(async () => {
  jest.restoreAllMocks();
  for (const id of homeFixtureIds) {
    await getPool().query(
      "UPDATE compute_vms SET home_volume_id=NULL,desired_state='deleted',deleted_at=NOW() WHERE home_volume_id=$1",
      [id],
    );
    await getPool().query("DELETE FROM compute_volumes WHERE id=$1", [id]);
  }
  homeFixtureIds.clear();
  await fixtures.cleanup();
});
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

async function fixture(provider: "nebius" | "gcp" = "nebius") {
  const payer = randomUUID(),
    student = randomUUID(),
    vmId = randomUUID(),
    epoch = randomUUID(),
    consentId = randomUUID();
  fixtures.add(payer, student);
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1),($2)", [
    payer,
    student,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW()),($2,-10,'credit',NOW())",
    [payer, student],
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
  const binding = await reserveComputeVmFundingLocal({
    account_id: payer,
    source,
    resource_id: vmId,
    resource_generation: 1,
    funding_epoch: epoch,
    owner_account_id: student,
    owning_bay_id: getConfiguredBayId(),
    provider,
    hourly_cost_usd: "6",
    storage_hourly_cost_usd: "0.01",
    pricing_snapshot: { provider },
    requested_until: new Date(Date.now() + 25 * 60_000).toISOString(),
  });
  await checkComputeVmFundingLocal({
    account_id: payer,
    binding,
    dispatch: true,
  });
  await getPool().query(
    "UPDATE compute_funding_reservations SET dispatched_at=NOW()-interval '1 minute' WHERE id=$1",
    [binding.reservation_id],
  );
  const rate = { hourly_cost_usd: "6", pricing_snapshot: { provider } };
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,funding_mode,state,desired_state,stop_generation,boot_disk_id,provider,instance_generation,metadata,effective_pricing_model,desired_pricing_model)
    VALUES ($1,$2,$3,'personal-test',$1::uuid::text || '.example',2,'account-prepaid','ready','running',1,'retained-disk',$4,1,$5,'spot','spot')`,
    [
      vmId,
      student,
      getConfiguredBayId(),
      provider,
      {
        billing: {
          course_funding: { source, funding_epoch: epoch, binding },
          running_rates: { spot: rate, on_demand: rate },
          stopped_rate: { hourly_cost_usd: "0.01" },
        },
      },
    ],
  );
  const terms: VmPersonalFundingTerms = {
    vm_id: vmId,
    expected_funding_version: epoch,
    home_volume_ids: [],
    lane: "prepaid",
    cap_usd: "10",
    ends_at: new Date(Date.now() + 3600_000).toISOString(),
    activation: "immediate",
    fallback_reasons: [],
    stopped_vm: "kept",
  };
  // The isolated approval adapter owns the transition to approved. These fixtures
  // start after it; runtime code must still refuse pending or changed consent.
  await getPool().query(
    `INSERT INTO compute_vm_personal_consents (id,payer_account_id,vm_id,operation_id,terms,review,state,version,approval_url,approval_expires_at)
    VALUES ($1,$2,$3,$4,$5,'{}','approved',2,'https://approval.example/funding/test',NOW()+interval '15 minutes')`,
    [consentId, student, vmId, randomUUID(), terms],
  );
  const opts = {
    account_id: student,
    vm_id: vmId,
    consent_id: consentId,
    expected_version: 2,
    expected_funding_version: epoch,
    operation_id: randomUUID(),
  };
  return { payer, student, vmId, consentId, binding, terms, opts };
}

async function fixtureWithHome() {
  const f = await fixture("gcp");
  const volumeId = randomUUID(),
    epoch = randomUUID();
  homeFixtureIds.add(volumeId);
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,
    size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attached_vm_id,attachment_generation,created_at,ready_at,metadata)
    VALUES ($1,'personal-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid',10,10,10,'ready','ready','attached',$4,1,NOW(),NOW()-interval '1 minute',$5)`,
    [
      volumeId,
      f.student,
      getConfiguredBayId(),
      f.vmId,
      {
        billing: {
          rate: {
            hourly_cost_usd: "0.01",
            pricing_snapshot: { provider: "gcp" },
          },
          course_funding: {
            source: { ...f.binding.source, payer_account_id: f.payer },
            funding_epoch: epoch,
          },
        },
      },
    ],
  );
  const volume = await reserveCourseVolume(
    (await getComputeVolumeById(volumeId))!,
  );
  await requireCourseVolumeService(volume, true);
  await getPool().query(
    "UPDATE compute_funding_reservations SET dispatched_at=NOW()-interval '2 minutes' WHERE id=$1",
    [courseVolumeBinding(volume).reservation_id],
  );
  await getPool().query(
    "UPDATE compute_vms SET home_volume_id=$2 WHERE id=$1",
    [f.vmId, volumeId],
  );
  f.terms.home_volume_ids = [volumeId];
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=$2,review=$3 WHERE id=$1",
    [
      f.consentId,
      f.terms,
      {
        home_volumes: [
          {
            id: volumeId,
            name: volume.name,
            funding_epoch: epoch,
            resource_generation: 1,
            attachment_generation: 1,
            size_gb: 10,
            hourly_usd: "0.01",
          },
        ],
      },
    ],
  );
  return { ...f, volumeId, volume, volumeBinding: courseVolumeBinding(volume) };
}

async function stopForHomeHandoff(
  f: Awaited<ReturnType<typeof fixtureWithHome>>,
) {
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    `UPDATE compute_vms SET state='stopped',stopped_at=NOW(),
    metadata=jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',clock_timestamp(),'total_bytes',0)) WHERE id=$1`,
    [f.vmId],
  );
}

async function standaloneVolumeConsent({ cap_usd = "2", minutes = 20 } = {}) {
  const f = await fixtureWithHome();
  await getPool().query(
    "UPDATE compute_vms SET home_volume_id=NULL,desired_state='deleted',deleted_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await getPool().query(
    "UPDATE compute_volumes SET attached_vm_id=NULL,attachment_state='detached',attachment_generation=attachment_generation+1 WHERE id=$1",
    [f.volumeId],
  );
  const terms = {
    volume_id: f.volumeId,
    expected_funding_version: f.volumeBinding.funding_epoch,
    lane: "prepaid" as const,
    cap_usd,
    ends_at: new Date(Date.now() + minutes * 60_000).toISOString(),
    after_end: "kept" as const,
  };
  const opts = { account_id: f.student, terms, operation_id: randomUUID() };
  const preview = await previewVolumePersonalFunding(opts);
  const consent = await proposeVolumePersonalFunding(opts);
  const review = await reviewPersonalVolumeFunding(f.student, terms);
  return { ...f, terms, preview, consent, review };
}

async function fixtureWithPersonalHome() {
  const f = await fixture("gcp");
  const volumeId = randomUUID();
  homeFixtureIds.add(volumeId);
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,zone,role,funding_mode,
      size_gb,desired_size_gb,state,desired_state,attachment_state,attached_vm_id,attachment_generation,ready_at,metadata)
      VALUES ($1,'independent-home',$2,$3,'gcp','us-central1','us-central1-a','home','account-prepaid',10,10,'ready','ready','attached',$4,1,NOW(),$5)`,
    [
      volumeId,
      f.student,
      getConfiguredBayId(),
      f.vmId,
      { billing: { rate: { hourly_cost_usd: "0.01" } } },
    ],
  );
  await getPool().query(
    "UPDATE compute_vms SET home_volume_id=$2 WHERE id=$1",
    [f.vmId, volumeId],
  );
  f.terms.home_volume_ids = [volumeId];
  const preview = await previewVmPersonalFunding({
    account_id: f.student,
    terms: f.terms,
  });
  expect(preview.home_volumes![0]).toMatchObject({
    id: volumeId,
    funding_action: "preserve",
  });
  expect(preview.home_volumes![0].storage_delete_at).toBeUndefined();
  const volume = (await getComputeVolumeById(volumeId))!;
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=$2,review=$3 WHERE id=$1",
    [
      f.consentId,
      f.terms,
      {
        home_volumes: [
          {
            ...preview.home_volumes![0],
            funding_mode: volume.funding_mode,
            attachment_generation: 1,
            size_gb: 10,
          },
        ],
      },
    ],
  );
  return { ...f, volumeId, volume };
}

it("preserves an existing personal home disk and charges only the VM against its new cap", async () => {
  const f = await fixtureWithPersonalHome();
  const { volumeId, volume } = f;
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW(),metadata=jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',clock_timestamp(),'total_bytes',0)) WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("active");
  expect(await getComputeVolumeById(volumeId)).toEqual(volume);
  expect(
    (
      await getPool().query(
        "SELECT resource_id,resource_kind FROM compute_funding_reservations WHERE payer_account_id=$1",
        [f.student],
      )
    ).rows,
  ).toEqual([{ resource_id: f.vmId, resource_kind: "compute-vm" }]);
});

it("rejects incomplete home funding instead of treating it as an ordinary personal disk", async () => {
  const f = await fixtureWithPersonalHome();
  await getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding}',$2::jsonb) WHERE id=$1",
    [f.volumeId, JSON.stringify({ funding_epoch: randomUUID() })],
  );
  await expect(
    previewVmPersonalFunding({ account_id: f.student, terms: f.terms }),
  ).rejects.toThrow("Home volume funding is unknown");
});

it("doesn't review a home disk whose growth was cancelled but may still have happened", async () => {
  const f = await fixtureWithPersonalHome();
  await getPool().query(
    "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,requested}',$2::jsonb) WHERE id=$1",
    [f.volumeId, { size_gb: 20, rate: { hourly_cost_usd: "0.02" } }],
  );
  await expect(
    previewVmPersonalFunding({ account_id: f.student, terms: f.terms }),
  ).rejects.toThrow("wait for storage work");
});

it("does not apply an approved handoff after independent home funding changes", async () => {
  const f = await fixtureWithPersonalHome();
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW(),metadata=jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',clock_timestamp(),'total_bytes',0)) WHERE id=$1",
    [f.vmId],
  );
  await getPool().query(
    "UPDATE compute_volumes SET funding_mode='account-postpaid' WHERE id=$1",
    [f.volumeId],
  );
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("preparing");
  expect(
    (
      await getPool().query(
        "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1",
        [f.student],
      )
    ).rows,
  ).toEqual([]);
  expect((await getComputeVolumeById(f.volumeId))!.funding_mode).toBe(
    "account-postpaid",
  );
});

it("retries contended meter locks before financial work, without repeating a void callback", async () => {
  const db = getClient();
  await db.connect();
  const id = randomUUID();
  const key = `compute-funding-meter:vm:${id}`;
  const work = jest.fn(async () => {});
  let pending: Promise<unknown> | undefined;
  try {
    await db.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    await withFundingResourceMeterLock("vm", id, work);
    expect(work).not.toHaveBeenCalled();
    pending = withFundingResourceMeterLock("vm", id, work, {
      retryContention: true,
    });
    await delay(75);
    expect(work).not.toHaveBeenCalled();
    await db.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    await pending;
    expect(work).toHaveBeenCalledTimes(1);
    await withFundingResourceMeterLock("vm", id, work, {
      retryContention: true,
    });
    expect(work).toHaveBeenCalledTimes(2);
  } finally {
    await db.end();
    await pending;
  }
});

it("leaves persistently busy meter locks for a later sweep and does not retry failed work", async () => {
  const db = getClient();
  await db.connect();
  const id = randomUUID();
  const key = `compute-funding-meter:vm:${id}`;
  const work = jest.fn(async () => {
    throw new Error("handoff unavailable");
  });
  try {
    await db.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    await expect(
      withFundingResourceMeterLock("vm", id, work, { retryContention: true }),
    ).resolves.toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    await db.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    await expect(
      withFundingResourceMeterLock("vm", id, work, { retryContention: true }),
    ).rejects.toThrow("handoff unavailable");
    expect(work).toHaveBeenCalledTimes(1);
  } finally {
    await db.end();
  }
});

it("upgrades existing VM-only consents to permit exactly one standalone volume", async () => {
  const db = getClient();
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      "DELETE FROM compute_vm_personal_consents WHERE vm_id IS NULL",
    );
    await db.query(
      "ALTER TABLE compute_vm_personal_consents ALTER COLUMN vm_id SET NOT NULL",
    );
    await syncTableSchemaColumnInvariants(db, {
      name: "compute_vm_personal_consents",
      primary_key: "id",
      fields: SCHEMA.compute_vm_personal_consents.fields,
    });
    expect(
      (
        await db.query(
          "SELECT is_nullable FROM information_schema.columns WHERE table_name='compute_vm_personal_consents' AND column_name='vm_id'",
        )
      ).rows[0].is_nullable,
    ).toBe("YES");
    expect(
      (
        await db.query(
          "SELECT convalidated FROM pg_constraint WHERE conrelid='compute_vm_personal_consents'::regclass AND conname='compute_personal_consents_resource'",
        )
      ).rows[0].convalidated,
    ).toBe(true);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

async function approveStandalone(
  f: Awaited<ReturnType<typeof standaloneVolumeConsent>>,
) {
  await withFundingAccountTransaction(f.student, (db) =>
    approvePersonalVolumeFunding({
      db,
      payer_account_id: f.student,
      intent_id: f.consent.id,
      terms: f.terms,
      review: f.review,
    }),
  );
  const approved = (await getVolumePersonalFunding({
    account_id: f.student,
    volume_id: f.volumeId,
  }))!;
  return {
    account_id: f.student,
    volume_id: f.volumeId,
    consent_id: approved.id,
    expected_version: approved.version,
    operation_id: randomUUID(),
  };
}

it("funds detached storage after VM deletion through proposal, approval, one cutover, and cancellation", async () => {
  const f = await standaloneVolumeConsent();
  expect(f.preview.volume_name).toBe(f.volume.name);
  expect(f.consent.state).toBe("pending");
  const request = await approveStandalone(f);
  const applied = await switchVolumePersonalFunding(request);
  expect(applied.state).toBe("active");
  expect(await switchVolumePersonalFunding(request)).toEqual(applied);
  const volume = (await getComputeVolumeById(f.volumeId))!;
  const binding = courseVolumeBinding(volume);
  expect(binding.source).toEqual({
    kind: "personal",
    consent_id: f.consent.id,
  });
  expect(Date.parse(binding.storage_delete_at)).toBeLessThanOrEqual(
    Date.parse(f.preview.storage_delete_at),
  );
  expect((await getComputeVmById(f.vmId))!.desired_state).toBe("deleted");
  await meterCourseVolume(volume);
  expect(
    (
      await getPool().query(
        "SELECT state FROM compute_funding_reservations WHERE id=$1",
        [f.volumeBinding.reservation_id],
      )
    ).rows[0].state,
  ).toBe("settled");
  const cancel = {
    ...request,
    expected_version: applied.version,
    operation_id: randomUUID(),
  };
  expect((await clearVolumePersonalFunding(cancel)).state).toBe("cancelled");
  await expect(requireCourseVolumeService(volume)).rejects.toThrow(
    "authorization ended",
  );
  expect((await getComputeVolumeById(f.volumeId))!.desired_state).toBe("ready");
  await getPool().query(
    "UPDATE compute_volumes SET deleted_at=NOW(),desired_state='deleted' WHERE id=$1",
    [f.volumeId],
  );
  await meterCourseVolume((await getComputeVolumeById(f.volumeId))!);
  expect(
    Number(
      (await getVolumePersonalFunding({
        account_id: f.student,
        volume_id: f.volumeId,
      }))!.committed_usd,
    ),
  ).toBe(0);
});

it("standalone storage can't be reviewed or approved with an earlier text, which said that the disk is deleted", async () => {
  const f = await standaloneVolumeConsent();
  const { after_end: _, ...terms } = f.terms;
  const opts = { account_id: f.student, terms, operation_id: randomUUID() };
  for (const request of [
    () => previewVolumePersonalFunding(opts),
    () => proposeVolumePersonalFunding(opts),
    () =>
      withFundingAccountTransaction(f.student, (db) =>
        approvePersonalVolumeFunding({
          db,
          payer_account_id: f.student,
          intent_id: f.consent.id,
          terms,
          review: f.review,
        }),
      ),
  ])
    await expect(request()).rejects.toThrow("make a new request");
  await expect(
    previewVolumePersonalFunding({
      ...opts,
      terms: { ...terms, after_end: "deleted" as any },
    }),
  ).rejects.toThrow("Invalid personal storage funding terms");
});

type Kept = Awaited<ReturnType<typeof keptAlone>>;
async function keptAlone(
  earlier = false,
  limits?: Parameters<typeof standaloneVolumeConsent>[0],
) {
  const f = await standaloneVolumeConsent(limits);
  const request = await approveStandalone(f);
  if (earlier)
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET terms=terms-'after_end' WHERE id=$1",
      [f.consent.id],
    );
  const applied = await switchVolumePersonalFunding(request);
  await requireCourseVolumeService(
    (await getComputeVolumeById(f.volumeId))!,
    true,
  );
  // (a VM of its owner's that uses it)
  const vm = randomUUID();
  await getPool().query(
    "INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,home_volume_id,state,desired_state) VALUES ($1,$2,$3,$4,'ready','running')",
    [vm, f.student, getConfiguredBayId(), f.volumeId],
  );
  return { ...f, request, applied, vm };
}

describe("the end of the agreement for a disk that its owner keeps without a VM", () => {
  const read = async (f: Kept) => (await getComputeVolumeById(f.volumeId))!;
  const consent = async (f: Kept) =>
    (await getVolumePersonalFunding({
      account_id: f.student,
      volume_id: f.volumeId,
    }))!;
  const purchases = async (f: Kept) =>
    (
      await getPool().query(
        `SELECT cost,cost_per_hour,period_start,period_end FROM purchases
          WHERE account_id=$1 AND service='dedicated-host' AND description->>'host_id'=$2 ORDER BY period_start,id`,
        [f.student, f.volumeId],
      )
    ).rows;
  const work = async (f: Kept) =>
    (
      await getPool().query(
        "SELECT * FROM compute_resource_work WHERE resource_id=ANY($1::uuid[]) AND state='queued'",
        [[f.volumeId, f.vm]],
      )
    ).rows;
  const look = async () => {
    await enforceComputeVolumeFunding();
    await enqueueCourseVolumeDeadlines();
  };
  const accounts = (f: Kept) => [f.payer, f.student];
  /** A renewal is due, and refused, long before the agreement's end time. */
  const notRenewed = async (f: Kept) => {
    // (each is due when 5 of its 15 minutes are left)
    await elapse(accounts(f), 4);
    let renewals = -1;
    let before: string;
    do {
      expect((renewals += 1)).toBeLessThan(8);
      await elapse(accounts(f), 12);
      before = courseVolumeBinding(await read(f)).stop_at;
      await requireCourseVolumeService(await read(f), false, true);
    } while (courseVolumeBinding(await read(f)).stop_at !== before);
    // (the limit is enough for some, a site that has it switched off makes none)
    expect(renewals > 0).toBe(mockCourseFundingOn);
    expect(Date.parse((await consent(f)).terms.ends_at)).toBeGreaterThan(
      Date.now() + 20 * 3600_000,
    );
    await elapse(accounts(f), 10);
    const volume = await read(f);
    expect(() => assertCourseVolumeAttachable(volume)).toThrow(
      "Try again in a few minutes",
    );
  };
  afterEach(() => {
    mockCourseFundingOn = true;
  });

  it.each([
    ["its end time", async (f: Kept) => await elapse(accounts(f), 30), {}],
    [
      "that it is cancelled",
      async (f: Kept) => {
        await clearVolumePersonalFunding({
          ...f.request,
          expected_version: f.applied.version,
          operation_id: randomUUID(),
        });
        await elapse(accounts(f), 2);
      },
      {},
    ],
    [
      "an end time long before the first look at it",
      async (f: Kept) => await elapse(accounts(f), 100 * 60),
      {},
    ],
    [
      "that its limit is used up before its end time",
      notRenewed,
      { minutes: 24 * 60, cap_usd: "0.75" },
    ],
    [
      "that CoCalc doesn't renew it",
      async (f: Kept) => {
        mockCourseFundingOn = false;
        await notRenewed(f);
      },
      { minutes: 24 * 60 },
    ],
  ] as [
    string,
    (f: Kept) => Promise<void>,
    Parameters<typeof standaloneVolumeConsent>[0],
  ][])(
    "%s: it is an ordinary one, charged from there, and its VM runs on",
    async (_why, end, limits) => {
      const f = await keptAlone(false, limits);
      await look();
      expect(publicVolumeFundingStatus(await read(f))).toMatchObject({
        after_end: "kept",
      });
      for (const time of ["storage_delete_at", "storage_funded_until"])
        expect(publicVolumeFundingStatus(await read(f))).not.toHaveProperty(
          time,
        );
      expect((await read(f)).metadata.billing.course_funding.alone).toBe(
        "kept",
      );
      expect(await endPersonalVolumeFunding(f.volumeId)).toBe(false);

      await end(f);
      const until = courseVolumeBinding(await read(f)).storage_delete_at;
      // (one look ends it, the next opens its usual charge)
      await look();
      await look();
      const volume = await read(f);
      expect(volume.metadata.billing.course_funding).toBeUndefined();
      expect(publicVolumeFundingStatus(volume)).toBeUndefined();
      expect(volume).toMatchObject({
        desired_state: "ready",
        state: "ready",
        funding_mode: "account-prepaid",
      });
      const { ended_at, started_at } =
        volume.metadata.billing.past_course_funding;
      expect(Date.parse(ended_at)).toBeLessThanOrEqual(Date.parse(until));
      await enforceComputeVolumeFunding();
      const queued = await work(f);
      expect(queued.map((w) => [w.resource_id, w.action])).toEqual([
        [f.volumeId, "funding_transition"],
      ]);
      await handleComputeWork(queued[0]);

      const rows = await purchases(f);
      const open = rows.filter((r) => !r.period_end);
      expect(open.map((r) => r.period_start)).toEqual([new Date(ended_at)]);
      expect(Number(open[0].cost_per_hour)).toBe(0.01);
      const paid = rows
        .filter((r) => r.period_end)
        .reduce((n, r) => n + Number(r.cost), 0);
      const agreed =
        ((Date.parse(ended_at) - Date.parse(started_at)) / 3600_000) * 0.01;
      expect(Math.abs(paid - agreed)).toBeLessThan(0.01);
      expect((await read(f)).billing_state).toBe("storage");

      expect((await getComputeVmById(f.vm))!.desired_state).toBe("running");
      const {
        rows: [hold],
      } = await getPool().query(
        "SELECT SUM(remaining_usd) AS held FROM account_funding_holds WHERE payer_account_id=$1",
        [f.student],
      );
      expect(Number(hold.held)).toBe(0);
      // the consent is closed too, and nothing changes any more
      await closeEndedVolumePersonalConsents();
      expect(await consent(f)).toMatchObject({
        committed_usd: "0.0000000000",
      });
      expect(["cancelled", "expired"]).toContain((await consent(f)).state);
      await look();
      expect(await purchases(f)).toEqual(rows);
      expect((await read(f)).desired_state).toBe("ready");
    },
    60_000,
  );

  it("closes its consent if it ended before the time in it", async () => {
    const f = await keptAlone();
    await getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,service_ended_at}',to_jsonb(NOW())) WHERE id=$1",
      [f.volumeId],
    );
    expect(await endPersonalVolumeFunding(f.volumeId)).toBe(true);
    expect((await consent(f)).state).toBe("active");
    await closeEndedVolumePersonalConsents();
    expect((await consent(f)).state).toBe("cancelled");
  });

  it("with an earlier approval: nothing is charged after the time in it, nothing deletes the disk, and admins are told", async () => {
    const f = await keptAlone(true);
    expect(
      (await read(f)).metadata.billing.course_funding.alone,
    ).toBeUndefined();
    await elapse(accounts(f), 100 * 60);
    await look();
    await look();
    const volume = await read(f);
    expect(volume.desired_state).toBe("ready");
    expect(courseVolumeBinding(volume).source.kind).toBe("personal");
    expect((await work(f)).map((w) => w.action)).toEqual(["stop"]);
    const rows = await purchases(f);
    for (const { period_end } of rows) expect(period_end).not.toBeNull();
    await elapse(accounts(f), 24 * 60);
    await look();
    expect((await purchases(f)).length).toBe(rows.length);
    const [listed] = (await listRetainedCourseStorage()).filter(
      ({ id }) => id === f.volumeId,
    );
    expect(listed.problems).toContainEqual(
      expect.stringContaining("EARLIER APPROVAL"),
    );
  }, 60_000);
});

it("reads and withdraws personal storage consent without requiring a local resource row", async () => {
  const f = await standaloneVolumeConsent();
  const request = await approveStandalone(f);
  const applied = await switchVolumePersonalFunding(request);
  await getPool().query(
    "UPDATE compute_volumes SET owning_bay_id='remote-resource-bay' WHERE id=$1",
    [f.volumeId],
  );
  const before = await getComputeVolumeById(f.volumeId);
  const read = await getVolumePersonalFunding({
    account_id: f.student,
    volume_id: f.volumeId,
  });
  expect(read).toEqual(applied);
  const cancel = {
    ...request,
    expected_version: applied.version,
    operation_id: randomUUID(),
  };
  const result = await clearVolumePersonalFunding(cancel);
  expect(result.state).toBe("cancelled");
  expect(result.committed_usd).toBe(applied.committed_usd);
  expect(await clearVolumePersonalFunding(cancel)).toEqual(result);
  expect(await getComputeVolumeById(f.volumeId)).toEqual(before);
  expect(
    await getVolumePersonalFunding({
      account_id: f.payer,
      volume_id: f.volumeId,
    }),
  ).toBeNull();
  await expect(
    clearVolumePersonalFunding({ ...cancel, account_id: f.payer }),
  ).rejects.toThrow("Storage consent not found");
});

it.each(["attachment", "size", "epoch", "deletion"])(
  "rejects a changed standalone storage approval: %s",
  async (change) => {
    const f = await standaloneVolumeConsent();
    const request = await approveStandalone(f);
    const update = {
      attachment: "attachment_generation=attachment_generation+1",
      size: "size_gb=20,desired_size_gb=20",
      epoch: `metadata=jsonb_set(metadata,'{billing,course_funding,funding_epoch}',to_jsonb('${randomUUID()}'::text))`,
      deletion: "desired_state='deleted'",
    }[change]!;
    await getPool().query(`UPDATE compute_volumes SET ${update} WHERE id=$1`, [
      f.volumeId,
    ]);
    await expect(switchVolumePersonalFunding(request)).rejects.toThrow();
    expect(
      (
        await getPool().query(
          "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1",
          [f.student],
        )
      ).rows,
    ).toHaveLength(0);
  },
);

it("requires isolated approval and ownership for standalone storage and ends deleted consent without new service", async () => {
  const f = await standaloneVolumeConsent();
  const request = {
    account_id: f.student,
    volume_id: f.volumeId,
    consent_id: f.consent.id,
    expected_version: f.consent.version,
    operation_id: randomUUID(),
  };
  await expect(switchVolumePersonalFunding(request)).rejects.toThrow(
    "approved",
  );
  await expect(
    previewVolumePersonalFunding({ account_id: f.payer, terms: f.terms }),
  ).rejects.toThrow("owner");
  await getPool().query(
    "UPDATE compute_volumes SET desired_state='deleted',deleted_at=NOW() WHERE id=$1",
    [f.volumeId],
  );
  await closeEndedVolumePersonalConsents();
  expect(
    (await getVolumePersonalFunding({
      account_id: f.student,
      volume_id: f.volumeId,
    }))!.state,
  ).toBe("cancelled");
});

it("hands off the reviewed home disk once, settles its old payer, and retains independent storage after VM deletion", async () => {
  const f = await fixtureWithHome();
  f.terms.ends_at = new Date(Date.now() + 20 * 60_000).toISOString();
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=$2 WHERE id=$1",
    [f.consentId, f.terms],
  );
  const preview = await previewVmPersonalFunding({
    account_id: f.student,
    terms: f.terms,
  });
  expect(preview.home_volumes).toEqual([
    expect.objectContaining({ id: f.volumeId, hourly_usd: "0.01" }),
  ]);
  await stopForHomeHandoff(f);
  await Promise.all([
    processVmPersonalFundingHandoffs(),
    processVmPersonalFundingHandoffs(),
  ]);
  const volume = (await getComputeVolumeById(f.volumeId))!;
  const next = courseVolumeBinding(volume);
  expect(next.source).toEqual({ kind: "personal", consent_id: f.consentId });
  expect(next.resource_generation).toBe(2);
  expect(next.reservation_id).not.toBe(f.consentId);
  expect(next.egress_usd).toBe("0");
  expect(Date.parse(next.storage_delete_at)).toBeLessThanOrEqual(
    Date.parse(preview.home_volumes![0].storage_delete_at),
  );
  expect(
    (
      await getPool().query(
        "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1",
        [f.student],
      )
    ).rows,
  ).toHaveLength(2);
  await requireCourseVolumeService(volume, true, true);
  await meterCourseVolume(volume);
  await meterCourseVolume(volume);
  const old = (
    await getPool().query(
      "SELECT state,released_usd,pricing_snapshot FROM compute_funding_reservations WHERE id=$1",
      [f.volumeBinding.reservation_id],
    )
  ).rows[0];
  expect(old.state).toBe("settled");
  expect(Number(old.released_usd)).toBeGreaterThan(0);
  expect(old.pricing_snapshot.meter.transferred_at).toBe(
    volume.metadata.billing.course_funding.started_at,
  );
  await getPool().query(
    "UPDATE compute_vms SET desired_state='deleted',deleted_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("active");
  await requireCourseVolumeService((await getComputeVolumeById(f.volumeId))!);
  // A delayed course deadline cannot mutate the successor epoch.
  await endCourseVolumeService(f.volume);
  expect(
    (await getComputeVolumeById(f.volumeId))!.metadata.billing.course_funding
      .service_ended_at,
  ).toBeUndefined();
  await getPool().query(
    "UPDATE compute_volumes SET desired_state='deleted',deleted_at=NOW() WHERE id=$1",
    [f.volumeId],
  );
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("cancelled");
  await meterCourseVolume((await getComputeVolumeById(f.volumeId))!);
  expect(
    publicVolumeFundingStatus((await getComputeVolumeById(f.volumeId))!),
  ).toMatchObject({
    label: "Personal funding",
    state: "closed",
    committed_usd: "0.0000000000",
  });
});

it("switches a VM and home volume kept after course funding ended to personal funding", async () => {
  const f = await fixtureWithHome();
  await getPool().query(
    `UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=NOW(),
     metadata=jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',$2::text,'total_bytes',0)) WHERE id=$1`,
    [f.vmId, new Date(Date.now() + 1000).toISOString()],
  );
  await elapse([f.payer, f.student], 80 * 60);
  const vm = (await getComputeVmById(f.vmId))!;
  await meterCourseVm(vm, false, {
    bytes: 0,
    complete_through: vm.metadata.billing.egress.metered_through_at,
    finalized: false,
  });
  await endCourseVolumeService((await getComputeVolumeById(f.volumeId))!);
  await meterCourseVolume((await getComputeVolumeById(f.volumeId))!);
  const old = async () =>
    (
      await getPool().query(
        "SELECT state,spent_usd,released_usd FROM compute_funding_reservations WHERE payer_account_id=$1 ORDER BY id",
        [f.payer],
      )
    ).rows;
  const kept = await old();
  expect(kept.map((r) => r.state)).toEqual(["settled", "settled"]);
  await switchVmPersonalFunding(f.opts);
  await processVmPersonalFundingHandoffs();
  expect(
    courseVmBinding((await getComputeVmById(f.vmId))!).source,
  ).toMatchObject({ kind: "personal" });
  const volume = (await getComputeVolumeById(f.volumeId))!;
  expect(courseVolumeBinding(volume).source.kind).toBe("personal");
  await requireCourseVolumeService(volume, true);
  // settling the course's part again changes nothing
  await meterCourseVm((await getComputeVmById(f.vmId))!);
  await meterCourseVolume(volume);
  expect(await old()).toEqual(kept);
});

it("does not cut over while an old home-volume meter is awaiting its payer", async () => {
  const f = await fixtureWithHome();
  await stopForHomeHandoff(f);
  const api = await payerApi(f.payer);
  const settle = api.settleComputeVmFunding;
  let entered!: () => void;
  const enteredMeter = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  jest
    .spyOn(api, "settleComputeVmFunding")
    .mockImplementation(async (request) => {
      if (request.binding.reservation_id === f.volumeBinding.reservation_id) {
        entered();
        await released;
      }
      return settle(request);
    });
  const metering = meterCourseVolume(f.volume);
  try {
    await enteredMeter;
    await processVmPersonalFundingHandoffs();
    expect(
      courseVolumeBinding((await getComputeVolumeById(f.volumeId))!).source
        .kind,
    ).toBe("course");
  } finally {
    release();
    await metering;
  }
  await processVmPersonalFundingHandoffs();
  const volume = (await getComputeVolumeById(f.volumeId))!;
  expect(courseVolumeBinding(volume).source.kind).toBe("personal");
  await meterCourseVolume(volume);
  const {
    rows: [old],
  } = await getPool().query(
    "SELECT state,pricing_snapshot FROM compute_funding_reservations WHERE id=$1",
    [f.volumeBinding.reservation_id],
  );
  expect(old.state).toBe("settled");
  expect(old.pricing_snapshot.meter.running_until).toBe(
    volume.metadata.billing.course_funding.started_at,
  );
});

it("skips VM and volume observations while a handoff holds their meter locks", async () => {
  const f = await fixtureWithHome();
  const spy = jest.spyOn(await payerApi(f.payer), "settleComputeVmFunding");
  await withFundingResourceMeterLock("vm", f.vmId, async () => {
    await withFundingResourceMeterLock("volume", f.volumeId, async () => {
      await meterCourseVm((await getComputeVmById(f.vmId))!);
      await meterCourseVolume(f.volume);
    });
  });
  expect(spy).not.toHaveBeenCalled();
});

it("settles a confirmed cutover after a legacy late observation without reversing posted charges", async () => {
  const f = await fixtureWithHome();
  await stopForHomeHandoff(f);
  await processVmPersonalFundingHandoffs();
  const volume = (await getComputeVolumeById(f.volumeId))!;
  const cutover = Date.parse(volume.metadata.billing.course_funding.started_at);
  // Reproduce an old worker that read the previous epoch while cutover committed.
  await getPool().query("SELECT pg_sleep(0.025)");
  const late = new Date(cutover + 1).toISOString();
  await settleComputeVmFundingLocal({
    account_id: f.payer,
    binding: f.volumeBinding,
    running_started_at: f.volume.ready_at!.toISOString(),
    running_until: late,
    meter_as_of: late,
  });
  await meterCourseVolume(volume);
  const {
    rows: [old],
  } = await getPool().query(
    "SELECT state,spent_usd,pricing_snapshot FROM compute_funding_reservations WHERE id=$1",
    [f.volumeBinding.reservation_id],
  );
  expect(old.state).toBe("settled");
  expect(Number(old.spent_usd)).toBe(0);
  expect(old.pricing_snapshot.meter.running_until).toBe(
    new Date(cutover).toISOString(),
  );
});

it.each(["size", "attachment", "epoch", "delete"])(
  "does not move either payer after the reviewed volume changes: %s",
  async (change) => {
    const f = await fixtureWithHome();
    await stopForHomeHandoff(f);
    const sql = {
      size: "size_gb=20,desired_size_gb=20",
      attachment: "attachment_generation=attachment_generation+1",
      epoch:
        "metadata=jsonb_set(metadata,'{billing,course_funding,funding_epoch}',to_jsonb('changed'::text))",
      delete: "desired_state='deleted'",
    }[change]!;
    await getPool().query(`UPDATE compute_volumes SET ${sql} WHERE id=$1`, [
      f.volumeId,
    ]);
    await processVmPersonalFundingHandoffs();
    expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
      "course",
    );
    expect(
      (
        await getPool().query(
          "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1",
          [f.student],
        )
      ).rows,
    ).toHaveLength(0);
  },
);

it("settles every existing disk growth slice at the same personal cutover", async () => {
  const f = await fixtureWithHome();
  let volume = await reserveCourseVolumeGrowth(f.volume, {
    operation_id: randomUUID(),
    expected_funding_version: f.volumeBinding.funding_epoch,
    size_gb: 20,
    rate: { hourly_cost_usd: "0.02", pricing_snapshot: { provider: "gcp" } },
  });
  await requireCourseVolumeService(volume, true);
  await recordCourseVolumeGrowth(volume, 20);
  await getPool().query(
    "UPDATE compute_volumes SET size_gb=20,state='ready' WHERE id=$1",
    [f.volumeId],
  );
  await getPool().query(
    `UPDATE compute_vm_personal_consents SET review=jsonb_set(jsonb_set(review,'{home_volumes,0,size_gb}','20'),'{home_volumes,0,hourly_usd}','"0.02"') WHERE id=$1`,
    [f.consentId],
  );
  await stopForHomeHandoff(f);
  await processVmPersonalFundingHandoffs();
  volume = (await getComputeVolumeById(f.volumeId))!;
  expect(volume.metadata.billing.course_funding.history).toHaveLength(2);
  expect(volume.metadata.billing.course_funding.growth).toBeUndefined();
  await meterCourseVolume(volume);
  const rows = (
    await getPool().query(
      "SELECT state,pricing_snapshot FROM compute_funding_reservations WHERE payer_account_id=$1 AND resource_id=$2",
      [f.payer, f.volumeId],
    )
  ).rows;
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.state).toBe("settled");
    expect(row.pricing_snapshot.meter.transferred_at).toBe(
      volume.metadata.billing.course_funding.started_at,
    );
  }
});

postgresIt(
  "uses volume-before-VM locks while a concurrent disk operation holds the volume",
  async () => {
    const f = await fixtureWithHome();
    await stopForHomeHandoff(f);
    // The normal test pool has two connections. Keep the competing resource
    // operation outside it so this tests PostgreSQL locks, not pool starvation.
    const db = getClient();
    await db.connect();
    let handoff: Promise<void> | undefined;
    try {
      await db.query("BEGIN");
      await db.query("SELECT id FROM compute_volumes WHERE id=$1 FOR UPDATE", [
        f.volumeId,
      ]);
      handoff = processVmPersonalFundingHandoffs();
      let waiting = false;
      for (let i = 0; i < 200; i++) {
        const { rows } = await getPool().query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM compute_volumes%'",
        );
        if (rows.length) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await db.query(
        "SELECT id FROM compute_vms WHERE id=$1 FOR UPDATE NOWAIT",
        [f.vmId],
      );
      await db.query("COMMIT");
      await handoff;
      expect(
        courseVolumeBinding((await getComputeVolumeById(f.volumeId))!).source
          .kind,
      ).toBe("personal");
    } finally {
      await db.query("ROLLBACK");
      await db.end();
      await handoff;
    }
  },
);

it("rolls back the VM reservation when the combined home-volume reservation exceeds the approved cap", async () => {
  const f = await fixtureWithHome();
  await stopForHomeHandoff(f);
  // Simulate another already-authorized resource consuming the remaining cap
  // after the preview. Reservation admission must still be atomic.
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET committed_usd=5.5 WHERE id=$1",
    [f.consentId],
  );
  await processVmPersonalFundingHandoffs();
  expect(
    (
      await getPool().query(
        "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1",
        [f.student],
      )
    ).rows,
  ).toHaveLength(0);
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "course",
  );
});

it.each([{ limit_usd: "0" }, { limit_usd: "100", expires_at: Date.now() - 1 }])(
  "does not activate personal funding with an unavailable deployment budget %j",
  async (budget) => {
    const f = await fixture();
    await switchVmPersonalFunding(f.opts);
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
      [f.vmId],
    );
    const load = jest
      .spyOn(exposure, "loadFundingExposureBudget")
      .mockResolvedValue(budget);
    await processVmPersonalFundingHandoffs();
    expect(load).toHaveBeenCalledWith(getConfiguredBayId());
    expect((await getComputeVmById(f.vmId))!.desired_state).toBe("stopped");
    expect(
      (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
        .state,
    ).toBe("preparing");
    expect(
      (
        await getPool().query(
          "SELECT id FROM account_funding_holds WHERE source_kind='resource' AND source_id=$1",
          [f.consentId],
        )
      ).rows,
    ).toEqual([]);
    load.mockRestore();
    await processVmPersonalFundingHandoffs();
    expect(
      (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
        .state,
    ).toBe("active");
  },
);

it("requires approved consent, reserves personal backing before worker restart, and settles both payers without overlap", async () => {
  const f = await fixture();
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET state='pending' WHERE id=$1",
    [f.consentId],
  );
  await expect(switchVmPersonalFunding(f.opts)).rejects.toThrow(
    /isolated-approved/,
  );
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET state='approved' WHERE id=$1",
    [f.consentId],
  );
  expect((await switchVmPersonalFunding(f.opts)).state).toBe("preparing");
  expect((await getComputeVmById(f.vmId))!.desired_state).toBe("stopped");
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("preparing");
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  const vm = (await getComputeVmById(f.vmId))!;
  const binding = courseVmBinding(vm);
  expect(binding.source).toEqual({ kind: "personal", consent_id: f.consentId });
  expect(vm.owner_account_id).toBe(f.student);
  expect(binding.resource_generation).toBe(2);
  expect(vm.desired_state).toBe("running");
  const { rows: instances } = await getPool().query(
    "SELECT generation,running_at FROM compute_vm_instances WHERE vm_id=$1",
    [vm.id],
  );
  expect(instances).toEqual([{ generation: 2, running_at: null }]);
  const {
    rows: [hold],
  } = await getPool().query(
    "SELECT remaining_usd FROM account_funding_holds WHERE source_kind='resource' AND source_id=$1",
    [binding.reservation_id],
  );
  expect(Number(hold.remaining_usd)).toBeGreaterThan(0);
  expect(Number(hold.remaining_usd)).toBeLessThanOrEqual(10);
  expect((await switchVmPersonalFunding(f.opts)).state).toBe("active");
  await checkComputeVmFundingLocal({
    account_id: f.student,
    binding,
    dispatch: true,
  });
  await updateComputeInstance(vm, { running: true, ready: true });
  await meterCourseVm(vm);
  const {
    rows: [personalMeter],
  } = await getPool().query(
    "SELECT pricing_snapshot#>>'{meter,running_started_at}' AS running_at FROM compute_funding_reservations WHERE id=$1",
    [binding.reservation_id],
  );
  expect(personalMeter.running_at).toEqual(expect.any(String));
  const {
    rows: [old],
  } = await getPool().query(
    "SELECT state,spent_usd,released_usd FROM compute_funding_reservations WHERE id=$1",
    [f.binding.reservation_id],
  );
  expect(old.state).toBe("settled");
  expect(Number(old.released_usd)).toBeGreaterThan(0);
  const consent = (await getVmPersonalFunding({
    account_id: f.student,
    vm_id: f.vmId,
  }))!;
  expect(
    (
      await clearVmPersonalFunding({
        account_id: f.student,
        vm_id: f.vmId,
        consent_id: consent.id,
        expected_version: consent.version,
        operation_id: randomUUID(),
      })
    ).state,
  ).toBe("cancelled");
  await expect(
    checkComputeVmFundingLocal({
      account_id: f.student,
      binding,
      dispatch: true,
    }),
  ).rejects.toThrow(/authorization ended/);
  await getPool().query(
    "UPDATE compute_vms SET desired_state='deleted',stopped_at=clock_timestamp(),deleted_at=clock_timestamp() WHERE id=$1",
    [f.vmId],
  );
  await meterCourseVm((await getComputeVmById(f.vmId))!);
  const settled = publicVmFundingStatus((await getComputeVmById(f.vmId))!);
  expect(settled).toMatchObject({
    state: "closed",
    committed_usd: "0.0000000000",
    remaining_usd: "0.0000000000",
    protected_storage_usd: "0.0000000000",
  });
  await meterCourseVm((await getComputeVmById(f.vmId))!);
  expect(
    publicVmFundingStatus((await getComputeVmById(f.vmId))!)!.committed_usd,
  ).toBe(settled!.committed_usd);
  await getPool().query(
    "UPDATE compute_vms SET metadata=metadata #- '{billing,course_funding,committed_usd}' WHERE id=$1",
    [f.vmId],
  );
  expect(publicVmFundingStatus((await getComputeVmById(f.vmId))!)!.state).toBe(
    "settling",
  );
  // Other fixtures leave terminal VM rows behind. Recovery is paginated, so
  // this randomly assigned VM need not occur in the first bounded batch.
  const {
    rows: [{ count }],
  } = await getPool().query<{ count: string }>(
    "SELECT count(*) FROM compute_vms WHERE owning_bay_id=$1 AND deleted_at IS NOT NULL",
    [getConfiguredBayId()],
  );
  for (let batch = 0; batch <= Math.ceil(Number(count) / 20); batch++) {
    await recoverTerminalCourseVmFunding();
    if (
      publicVmFundingStatus((await getComputeVmById(f.vmId))!)!
        .committed_usd === "0.0000000000"
    )
      break;
  }
  expect(
    publicVmFundingStatus((await getComputeVmById(f.vmId))!)!.committed_usd,
  ).toBe("0.0000000000");
});

it.each(["pending", "approved", "preparing"])(
  "ends %s personal consent when VM deletion is requested",
  async (state) => {
    const f = await fixture();
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET state=$2 WHERE id=$1",
      [f.consentId, state],
    );
    await getPool().query(
      "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
      [f.vmId],
    );
    await processVmPersonalFundingHandoffs();
    const consent = await getVmPersonalFunding({
      account_id: f.student,
      vm_id: f.vmId,
    });
    expect(consent!.state).toBe("cancelled");
    expect(
      (
        await getPool().query(
          "SELECT count(*)::int AS n FROM compute_funding_reservations WHERE payer_account_id=$1",
          [f.student],
        )
      ).rows[0].n,
    ).toBe(0);
    await processVmPersonalFundingHandoffs();
    expect(
      (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
        .version,
    ).toBe(consent!.version);
  },
);

describe("personal service when the payer's usage windows end", () => {
  /** As much time passes for the payer's usage windows too. */
  const pass = async (accounts: string[], minutes: number) => {
    await elapse(accounts, minutes);
    await getPool().query(
      `UPDATE account_usage_windows SET starts_at=starts_at-$2*INTERVAL '1 minute',
        resets_at=resets_at-$2*INTERVAL '1 minute' WHERE account_id=ANY($1::uuid[])`,
      [accounts, minutes],
    );
  };
  /** The 7-day window ends in 3 hours, the 5-hour one in 5. */
  const endSoon = async (account_id: string) =>
    await getPool().query(
      `UPDATE account_usage_windows SET starts_at=starts_at-(resets_at-NOW()-INTERVAL '3 hours'),
        resets_at=NOW()+INTERVAL '3 hours' WHERE account_id=$1 AND "window"='7d'`,
      [account_id],
    );
  const windowsOf = async (account_id: string) =>
    (
      await getPool().query(
        `SELECT "window",count(*)::integer AS count FROM account_usage_windows
          WHERE account_id=$1 GROUP BY 1 ORDER BY 1`,
        [account_id],
      )
    ).rows;
  const both = [
    { window: "5h", count: 2 },
    { window: "7d", count: 2 },
  ];
  const longer = async (consent_id: string) =>
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET terms=jsonb_set(terms,'{ends_at}',to_jsonb($2::text)) WHERE id=$1",
      [consent_id, new Date(Date.now() + 7 * 86400_000).toISOString()],
    );

  it("a VM runs on", async () => {
    const f = await fixture();
    const rate = {
      hourly_cost_usd: "0.05",
      pricing_snapshot: { provider: "nebius" },
    };
    await getPool().query(
      "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,running_rates}',$2::jsonb) WHERE id=$1",
      [f.vmId, { spot: rate, on_demand: rate }],
    );
    await longer(f.consentId);
    await switchVmPersonalFunding(f.opts);
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
      [f.vmId],
    );
    await processVmPersonalFundingHandoffs();
    const vm = async () => (await getComputeVmById(f.vmId))!;
    await requireCourseVmService(await vm(), true);
    await updateComputeInstance(await vm(), { running: true, ready: true });
    await getPool().query(
      "UPDATE compute_vms SET state='ready',stopped_at=NULL WHERE id=$1",
      [f.vmId],
    );
    await endSoon(f.student);
    // (as the sweep does each minute)
    for (let minutes = 0; minutes < 6 * 60; minutes += 4) {
      await pass([f.payer, f.student], 4);
      await observeRunning(f.vmId);
      expect(await enforceCourseVmFunding(await vm())).toBeUndefined();
      await meterCourseVm(await vm());
    }
    expect(await windowsOf(f.student)).toEqual(both);
  }, 30_000);

  it("a home volume stays in service", async () => {
    const f = await standaloneVolumeConsent();
    const request = await approveStandalone(f);
    await switchVolumePersonalFunding(request);
    await longer(f.consent.id);
    await endSoon(f.student);
    for (let minutes = 0; minutes < 6 * 60; minutes += 4) {
      await pass([f.payer, f.student], 4);
      await enforceCourseVolumeFunding(
        (await getComputeVolumeById(f.volumeId))!,
      );
    }
    const { metadata } = (await getComputeVolumeById(f.volumeId))!;
    expect(metadata!.billing.course_funding.service_ended_at).toBeUndefined();
    expect(await windowsOf(f.student)).toEqual(both);
  }, 30_000);
});

it("renews a personal VM for a day without its hold drifting to the cap", async () => {
  const f = await fixture();
  const rate = {
    hourly_cost_usd: "0.05",
    pricing_snapshot: { provider: "nebius" },
  };
  await getPool().query(
    "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,running_rates}',$2::jsonb) WHERE id=$1",
    [f.vmId, { spot: rate, on_demand: rate }],
  );
  // 0.05/h for a day and 0.73 of protected storage need under 2
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=jsonb_set(jsonb_set(terms,'{cap_usd}','\"2.1\"'),'{ends_at}',to_jsonb($2::text)) WHERE id=$1",
    [f.consentId, new Date(Date.now() + 7 * 86400_000).toISOString()],
  );
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  let vm = (await getComputeVmById(f.vmId))!;
  const id = courseVmBinding(vm).reservation_id;
  await checkComputeVmFundingLocal({
    account_id: f.student,
    binding: courseVmBinding(vm),
    dispatch: true,
  });
  await updateComputeInstance(vm, { running: true, ready: true });
  await getPool().query(
    "UPDATE compute_vms SET state='ready',stopped_at=NULL WHERE id=$1",
    [f.vmId],
  );
  let hours = 0;
  const serve = async () => {
    const minutes = hours === 0 ? 15.5 : 10.5;
    await elapse([f.payer, f.student], minutes);
    hours += minutes / 60;
    await observeRunning(f.vmId);
    vm = (await getComputeVmById(f.vmId))!;
    await requireCourseVmService(vm, false, true);
    await meterCourseVm((await getComputeVmById(f.vmId))!);
  };
  while (hours < 24) await serve();
  const read = async () =>
    (
      await getPool().query(
        `SELECT r.authorized_until,r.authorized_usd::float8 AS authorized,r.spent_usd::float8 AS spent,r.protected_usd::float8 AS protected,
      h.remaining_usd::float8 AS remaining,c.committed_usd::float8 AS committed,c.spent_usd::float8 AS consent_spent
      FROM compute_funding_reservations r JOIN account_funding_holds h ON h.id=r.personal_hold_id
      JOIN compute_vm_personal_consents c ON c.id=$2 WHERE r.id=$1`,
        [id, f.consentId],
      )
    ).rows[0];
  const held = await read();
  expect(held.spent).toBeCloseTo(0.05 * hours, 1);
  // the run to 20 minutes from now, and 72 h of storage
  expect(held.authorized).toBeGreaterThanOrEqual(0.05 * hours + 0.72);
  expect(held.authorized).toBeLessThan(0.05 * (hours + 0.34) + 0.73 + 0.02);
  expect(held.protected).toBeCloseTo(0.73, 2);
  expect(held.remaining).toBeCloseTo(held.authorized - held.spent, 9);
  expect(held.committed).toBeCloseTo(held.remaining, 9);
  expect(held.consent_spent).toBeCloseTo(held.spent, 9);

  const audit = async () =>
    (
      await auditFundingSnapshot(
        getPool() as any,
        f.student,
        getConfiguredBayId(),
      )
    ).findings.map(({ code }) => code);
  expect(await audit()).toEqual([]);

  // 0.05 too much, held everywhere: given back by the next renewal
  const inflate = async (held: string) => {
    await getPool().query(
      `UPDATE compute_funding_reservations SET authorized_usd=authorized_usd+0.05,
        pricing_snapshot=jsonb_set(pricing_snapshot,'{binding,authorized_usd}',to_jsonb((authorized_usd+0.05)::text)) WHERE id=$1`,
      [id],
    );
    await getPool().query(
      "UPDATE account_funding_holds SET authorized_usd=authorized_usd+0.05,remaining_usd=remaining_usd+$2 WHERE source_id=$1",
      [id, held],
    );
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET committed_usd=committed_usd+0.05 WHERE id=$1",
      [f.consentId],
    );
  };
  await inflate("0.05");
  await serve();
  const returned = await read();
  expect(returned.authorized).toBeLessThan(0.05 * (hours + 0.34) + 0.75);
  expect(returned.remaining).toBeCloseTo(
    returned.authorized - returned.spent,
    9,
  );
  expect(returned.remaining).toBeGreaterThanOrEqual(returned.protected);
  expect(returned.committed).toBeCloseTo(returned.remaining, 9);

  // The rollout no longer admits service: no extension, though this renewal
  // would hold less, and no money moves. (What is authorized still runs.)
  await inflate("0.05");
  await elapse([f.payer, f.student], 10.5);
  hours += 10.5 / 60;
  await observeRunning(f.vmId);
  const state = async () =>
    (
      await getPool().query(
        `SELECT to_jsonb(r) AS r,to_jsonb(h) AS h,to_jsonb(c) AS c
          FROM compute_funding_reservations r JOIN account_funding_holds h ON h.id=r.personal_hold_id
          JOIN compute_vm_personal_consents c ON c.id=$2 WHERE r.id=$1`,
        [id, f.consentId],
      )
    ).rows[0];
  const unchanged = await state();
  for (const budget of [
    { limit_usd: "100", expires_at: Date.now() - 1 },
    { limit_usd: "0" },
  ]) {
    const load = jest
      .spyOn(exposure, "loadFundingExposureBudget")
      .mockResolvedValue(budget);
    try {
      vm = (await getComputeVmById(f.vmId))!;
      await requireCourseVmService(vm, false, true);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      load.mockRestore();
    }
    expect(await state()).toEqual(unchanged);
  }
  // admitted again: extended, and the excess returned
  await requireCourseVmService((await getComputeVmById(f.vmId))!, false, true);
  await meterCourseVm((await getComputeVmById(f.vmId))!);
  expect((await read()).authorized).toBeLessThan(0.05 * (hours + 0.34) + 0.75);

  // held by the reservation, but not by the account's hold: kept, and the
  // renewal goes on
  await inflate("0");
  const before = await read();
  await serve();
  const kept = await read();
  // (`serve` moved the old end 10.5 minutes into the past)
  expect(+kept.authorized_until).toBeGreaterThan(
    +before.authorized_until - 10.5 * 60_000 + 60_000,
  );
  expect(kept.authorized).toBe(before.authorized);
  // an admin can see it
  expect(await audit()).toEqual(["personal_hold_reservation_mismatch"]);
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET committed_usd=committed_usd-0.05 WHERE id=$1",
    [f.consentId],
  );
  expect(await audit()).toEqual([
    "personal_consent_reservation_mismatch",
    "personal_hold_reservation_mismatch",
  ]);
  expect(kept.remaining).toBeCloseTo(
    before.remaining - (kept.spent - before.spent),
    9,
  );
}, 60_000);

it("expires active personal consent without releasing its existing commitments", async () => {
  const f = await fixture();
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  const before = (await getVmPersonalFunding({
    account_id: f.student,
    vm_id: f.vmId,
  }))!;
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=jsonb_set(terms,'{ends_at}',to_jsonb((NOW()-interval '1 second')::text)) WHERE id=$1",
    [f.consentId],
  );
  await processVmPersonalFundingHandoffs();
  const after = (await getVmPersonalFunding({
    account_id: f.student,
    vm_id: f.vmId,
  }))!;
  expect(after.state).toBe("expired");
  expect(after.committed_usd).toBe(before.committed_usd);
  expect(Number(after.committed_usd)).toBeGreaterThan(0);
  await expect(
    checkComputeVmFundingLocal({
      account_id: f.student,
      binding: courseVmBinding((await getComputeVmById(f.vmId))!),
    }),
  ).rejects.toThrow(/authorization ended/);
});

it("cannot start personal compute while old GCP egress is unmeasured", async () => {
  const f = await fixture("gcp");
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "course",
  );
});

it("fully reserves personal admission while preserving an earlier stop and deletion deadline", async () => {
  const f = await fixture();
  const stop = new Date(Date.now() + 6 * 60_000);
  const deletion = new Date(Date.now() + 18 * 60_000);
  f.terms.ends_at = deletion.toISOString();
  await getPool().query(
    "UPDATE compute_vms SET stop_at=$2,expires_at=$3 WHERE id=$1",
    [f.vmId, stop, deletion],
  );
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=$2 WHERE id=$1",
    [f.consentId, f.terms],
  );
  await expect(
    previewVmPersonalFunding({ account_id: f.student, terms: f.terms }),
  ).resolves.toMatchObject({ terms: { ...f.terms, cap_usd: "10.0000000000" } });
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  const vm = (await getComputeVmById(f.vmId))!;
  const binding = courseVmBinding(vm);
  expect(binding.source.kind).toBe("personal");
  expect(vm.stop_at).toEqual(stop);
  expect(vm.expires_at).toEqual(deletion);
  expect(Date.parse(binding.stop_at)).toBeLessThanOrEqual(stop.valueOf());
  expect(Date.parse(binding.authorized_until)).toBeLessThanOrEqual(
    deletion.valueOf(),
  );
  expect(Date.parse(binding.storage_delete_at)).toBe(deletion.valueOf());
  // The six-minute timer does not lower the minimum financial reservation.
  expect(Number(binding.authorized_usd)).toBeGreaterThan(2.5);
  expect(Number(binding.authorized_usd)).toBeLessThanOrEqual(10);
  await processVmPersonalFundingHandoffs();
  expect(
    courseVmBinding((await getComputeVmById(f.vmId))!).reservation_id,
  ).toBe(binding.reservation_id);
});

async function fallbackFixture(
  reason: "course_expired" | "course_exhausted" = "course_expired",
  provider: "gcp" | "nebius" = "nebius",
) {
  const f = await fixture(provider);
  f.terms.activation = "fallback";
  f.terms.fallback_reasons = [reason];
  f.binding.stop_at = new Date(Date.now() - 1000).toISOString();
  // (a 25-minute authorization ending in 5 minutes began 20 minutes ago)
  f.binding.authorized_until = new Date(Date.now() + 5 * 60_000).toISOString();
  await getPool().query(
    "UPDATE compute_funding_reservations SET created_at=created_at-interval '20 minutes',dispatched_at=dispatched_at-interval '20 minutes',authorized_until=$3,pricing_snapshot=jsonb_set(pricing_snapshot,'{binding}',$2::jsonb) WHERE id=$1",
    [
      f.binding.reservation_id,
      JSON.stringify(f.binding),
      f.binding.authorized_until,
    ],
  );
  await getPool().query(
    "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,course_funding,binding}',$2::jsonb) WHERE id=$1",
    [f.vmId, JSON.stringify(f.binding)],
  );
  if (f.binding.source.kind !== "course") throw Error("fixture source");
  if (reason === "course_expired")
    await getPool().query(
      "UPDATE compute_funding_grants SET ends_at=NOW() WHERE id=$1",
      [f.binding.source.grant_id],
    );
  else
    await getPool().query(
      "UPDATE compute_funding_grants SET authorized_usd=spent_usd+reserved_usd+released_usd WHERE id=$1",
      [f.binding.source.grant_id],
    );
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=$2,review=$3 WHERE id=$1",
    [
      f.consentId,
      f.terms,
      {
        resource_generation: 1,
        hourly_usd: "6",
        egress_cap_usd: provider === "gcp" ? "1" : "0",
      },
    ],
  );
  await enqueueCourseFundingDeadlines();
  expect(
    (await getComputeVmById(f.vmId))!.metadata.billing.course_funding
      .stop_intent,
  ).toBeDefined();
  // The provider-stop worker persists this edge; no provider calls in this suite.
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  return f;
}

it.each(["course_expired", "course_exhausted"] as const)(
  "automatic %s uses approved scope, prepares personal backing, and queues only one new generation",
  async (reason) => {
    const f = await fallbackFixture(reason);
    expect(
      (
        await getComputeVmFallbackDecisionLocal({
          account_id: f.payer,
          binding: f.binding,
        })
      ).reason,
    ).toBe(reason);
    await processVmPersonalFundingHandoffs();
    await processVmPersonalFundingHandoffs();
    const vm = (await getComputeVmById(f.vmId))!;
    expect(vm.owner_account_id).toBe(f.student);
    expect(courseVmBinding(vm).source).toEqual({
      kind: "personal",
      consent_id: f.consentId,
    });
    expect(vm.instance_generation).toBe(2);
    expect(
      (
        await getPool().query(
          "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1 AND resource_id=$2",
          [f.student, f.vmId],
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
        .state,
    ).toBe("active");
  },
);

it("a hold that already covers the next interval is not an exhausted course", async () => {
  const f = await fallbackFixture("course_exhausted");
  const reason = async () =>
    (
      await getComputeVmFallbackDecisionLocal({
        account_id: f.payer,
        binding: f.binding,
      })
    ).reason;
  expect(await reason()).toBe("course_exhausted");
  // (a renewal would add nothing, so no credit is missing)
  await getPool().query(
    "UPDATE compute_funding_reservations SET created_at=NOW(),dispatched_at=NOW() WHERE id=$1",
    [f.binding.reservation_id],
  );
  expect(await reason()).toBe(null);
});

it.each([
  "unapproved",
  "different-reason",
  "revoked",
  "suspended",
  "user-stop",
  "timer",
  "provider-error",
  "changed-version",
  "payer-outage",
  "personal-unfunded",
  "refilled",
])("does not infer automatic fallback from %s", async (failure) => {
  const f = await fallbackFixture();
  if (f.binding.source.kind !== "course") throw Error("fixture source");
  if (failure === "unapproved")
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET state='pending' WHERE id=$1",
      [f.consentId],
    );
  if (failure === "different-reason")
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET terms=jsonb_set(terms,'{fallback_reasons}','[\"course_exhausted\"]') WHERE id=$1",
      [f.consentId],
    );
  if (failure === "revoked")
    await getPool().query(
      "UPDATE compute_funding_grants SET state='revoked' WHERE id=$1",
      [f.binding.source.grant_id],
    );
  if (failure === "suspended") setPolicy(f.payer, { can_create_hosts: false });
  if (failure === "personal-unfunded")
    await getPool().query(
      "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,10,'other',NOW())",
      [f.student],
    );
  if (failure === "refilled")
    await getPool().query(
      "UPDATE compute_funding_grants SET ends_at=NOW()+interval '1 day' WHERE id=$1",
      [f.binding.source.grant_id],
    );
  if (failure === "user-stop") {
    await requestScheduledVmState({
      vm: (await getComputeVmById(f.vmId))!,
      desired_state: "stopped",
      actor_kind: "human",
      idempotency_key: randomUUID(),
    });
    await getPool().query(
      "UPDATE compute_vms SET state='stopped' WHERE id=$1",
      [f.vmId],
    );
  }
  if (failure === "timer")
    await getPool().query("UPDATE compute_vms SET stop_at=NOW() WHERE id=$1", [
      f.vmId,
    ]);
  if (failure === "provider-error")
    await getPool().query(
      "UPDATE compute_vms SET error='provider observation unavailable' WHERE id=$1",
      [f.vmId],
    );
  if (failure === "changed-version")
    await getPool().query(
      "UPDATE compute_vm_personal_consents SET terms=jsonb_set(terms,'{expected_funding_version}',to_jsonb($2::text)) WHERE id=$1",
      [f.consentId, randomUUID()],
    );
  if (failure === "payer-outage")
    jest
      .spyOn(await payerApi(f.payer), "getComputeVmFallbackDecision")
      .mockRejectedValue(Error("payer unavailable"));
  await processVmPersonalFundingHandoffs();
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "course",
  );
  expect(
    (
      await getPool().query(
        "SELECT id FROM compute_funding_reservations WHERE payer_account_id=$1 AND resource_id=$2",
        [f.student, f.vmId],
      )
    ).rows,
  ).toHaveLength(0);
});

it("cancellation between the payer reason reply and preparation wins the version fence", async () => {
  const f = await fallbackFixture();
  const api = await payerApi(f.payer);
  const original = api.getComputeVmFallbackDecision;
  jest
    .spyOn(api, "getComputeVmFallbackDecision")
    .mockImplementation(async (request) => {
      const decision = await original(request);
      if (request.binding.reservation_id !== f.binding.reservation_id)
        return decision;
      await clearVmPersonalFunding({
        account_id: f.student,
        vm_id: f.vmId,
        consent_id: f.consentId,
        expected_version: 2,
        operation_id: randomUUID(),
      });
      return decision;
    });
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("cancelled");
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "course",
  );
});

it("automatic GCP fallback waits for payer and resource egress watermarks", async () => {
  const f = await fallbackFixture("course_expired", "gcp");
  await processVmPersonalFundingHandoffs();
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "course",
  );
  await getPool().query(
    "UPDATE compute_funding_reservations SET pricing_snapshot=jsonb_set(pricing_snapshot,'{meter}',$2::jsonb) WHERE id=$1",
    [
      f.binding.reservation_id,
      JSON.stringify({
        egress_complete_through: new Date().toISOString(),
        public_egress_bytes: 0,
      }),
    ],
  );
  await processVmPersonalFundingHandoffs();
  expect(
    (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!
      .state,
  ).toBe("preparing");
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "course",
  );
  await getPool().query(
    "UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,egress}',$2::jsonb) WHERE id=$1",
    [
      f.vmId,
      JSON.stringify({
        metered_through_at: new Date().toISOString(),
        total_bytes: 0,
      }),
    ],
  );
  await processVmPersonalFundingHandoffs();
  expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
    "personal",
  );
});

it("releases the old GCP reservation when network accounting covers the stop but precedes storage handoff", async () => {
  const f = await fixture("gcp");
  await switchVmPersonalFunding(f.opts);
  const stoppedAt = new Date(Date.now() - 20_000).toISOString();
  const completeThrough = new Date(Date.now() - 10_000).toISOString();
  await getPool().query(
    `UPDATE compute_vms SET state='stopped',stopped_at=$2,
      metadata=jsonb_set(metadata,'{billing,egress}',$3::jsonb) WHERE id=$1`,
    [
      f.vmId,
      stoppedAt,
      JSON.stringify({ metered_through_at: completeThrough, total_bytes: 0 }),
    ],
  );
  await processVmPersonalFundingHandoffs();
  const vm = (await getComputeVmById(f.vmId))!;
  expect(courseVmBinding(vm).source.kind).toBe("personal");
  const prior = vm.metadata.billing.course_funding.history[0];
  expect(new Date(prior.transferred_at).valueOf()).toBeGreaterThan(
    Date.parse(completeThrough),
  );
  await meterCourseVm(vm);
  const {
    rows: [old],
  } = await getPool().query(
    "SELECT state,released_usd FROM compute_funding_reservations WHERE id=$1",
    [f.binding.reservation_id],
  );
  expect(old.state).toBe("settled");
  expect(Number(old.released_usd)).toBeGreaterThan(0);
  await meterCourseVm(vm);
  expect(
    (
      await getPool().query(
        "SELECT state,released_usd FROM compute_funding_reservations WHERE id=$1",
        [f.binding.reservation_id],
      )
    ).rows[0],
  ).toEqual(old);
});

it("does not release old funding for a missing or mismatched successor", async () => {
  const f = await fixture();
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  await processVmPersonalFundingHandoffs();
  const vm = (await getComputeVmById(f.vmId))!;
  const prior = vm.metadata.billing.course_funding.history[0];
  const request = {
    account_id: f.payer,
    binding: f.binding,
    running_until: prior.running_until,
    stopped_until: prior.transferred_at,
    transferred_at: prior.transferred_at,
    successor_reservation_id: prior.successor_reservation_id,
    successor_binding: prior.successor_binding,
  };
  for (const change of [
    { resource_id: randomUUID() },
    { owner_account_id: randomUUID() },
    { owning_bay_id: "wrong-bay" },
    { resource_generation: 1 },
    { reservation_id: randomUUID() },
  ])
    await expect(
      settleComputeVmFundingLocal({
        ...request,
        successor_binding: { ...request.successor_binding, ...change },
      }),
    ).rejects.toThrow(/successor funding identity/);
  const api = await payerApi(f.student);
  const lookup = jest
    .spyOn(api, "lookupComputeVmFunding")
    .mockResolvedValue(null);
  await expect(settleComputeVmFundingLocal(request)).rejects.toThrow(
    /has not committed/,
  );
  lookup.mockRejectedValue(new Error("successor payer unavailable"));
  await expect(settleComputeVmFundingLocal(request)).rejects.toThrow(
    /unavailable/,
  );
  expect(
    (
      await getPool().query(
        "SELECT released_usd FROM compute_funding_reservations WHERE id=$1",
        [f.binding.reservation_id],
      )
    ).rows[0].released_usd,
  ).toBe("0.0000000000");
  lookup.mockRestore();
  await meterCourseVm(vm);
  expect(
    (
      await getPool().query(
        "SELECT state FROM compute_funding_reservations WHERE id=$1",
        [f.binding.reservation_id],
      )
    ).rows[0].state,
  ).toBe("settled");
});

it("uses postpaid only when that exact lane is in the isolated-approved fallback", async () => {
  const f = await fallbackFixture();
  await getPool().query(
    "UPDATE compute_vm_personal_consents SET terms=jsonb_set(terms,'{lane}','\"postpaid\"') WHERE id=$1",
    [f.consentId],
  );
  await processVmPersonalFundingHandoffs();
  const vm = (await getComputeVmById(f.vmId))!;
  expect(courseVmBinding(vm).source.kind).toBe("personal");
  expect(vm.funding_mode).toBe("account-postpaid");
});

it("rotates the handoff batch so twenty blocked consents do not starve another VM", async () => {
  const f = await fixture();
  await switchVmPersonalFunding(f.opts);
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  const blocked: string[] = [];
  try {
    for (let i = 1; i <= 20; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      blocked.push(id);
      await getPool().query(
        `INSERT INTO compute_vm_personal_consents
        (id,payer_account_id,vm_id,operation_id,terms,review,state,version,approval_url,approval_expires_at,handoff)
        SELECT $1,payer_account_id,vm_id,$2,terms,review,'preparing',version,approval_url,approval_expires_at,'{"stop_generation":-1}'
        FROM compute_vm_personal_consents WHERE id=$3`,
        [id, randomUUID(), f.consentId],
      );
    }
    await processVmPersonalFundingHandoffs();
    expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
      "course",
    );
    await processVmPersonalFundingHandoffs();
    expect(courseVmBinding((await getComputeVmById(f.vmId))!).source.kind).toBe(
      "personal",
    );
  } finally {
    await getPool().query(
      "DELETE FROM compute_vm_personal_consents WHERE id=ANY($1::uuid[]) AND payer_account_id=$2",
      [blocked, f.student],
    );
  }
});

it("does not infer personal eligibility from having a course allowance", async () => {
  const f = await fixture();
  setPolicy(f.student, {
    has_active_second_factor: false,
    has_payment_method: false,
    can_create_hosts: false,
  });
  await expect(
    previewVmPersonalFunding({ account_id: f.student, terms: f.terms }),
  ).rejects.toThrow(/membership does not allow/);
  setPolicy(f.student, {
    has_active_second_factor: false,
    has_payment_method: false,
    can_create_hosts: true,
  });
  await expect(
    previewVmPersonalFunding({ account_id: f.student, terms: f.terms }),
  ).rejects.toThrow(/enable two-factor/);
});

it("a course's restart that was never applied is released also after its owner took over the VM", async () => {
  const f = await fixture();
  await getPool().query(
    "UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=NOW() WHERE id=$1",
    [f.vmId],
  );
  const restart = await prepareCourseVmRestart(
    (await getComputeVmById(f.vmId))!,
    randomUUID(),
    null,
  );
  await switchVmPersonalFunding(f.opts);
  await processVmPersonalFundingHandoffs();
  const personal = courseVmBinding((await getComputeVmById(f.vmId))!);
  expect(personal.source.kind).toBe("personal");
  const { reservation_id, stop_at } = restart!.binding;
  await getPool().query(
    `UPDATE compute_funding_reservations SET pricing_snapshot=jsonb_set(pricing_snapshot,'{binding,stop_at}',to_jsonb($2::text)) WHERE id=$1`,
    [reservation_id, new Date(Date.now() - 1000).toISOString()],
  );
  const later = Date.parse(stop_at) + 3600_000;
  jest.spyOn(restartClock, "now").mockImplementation(() => later);
  await releaseAbandonedCourseRestarts();
  const { rows } = await getPool().query(
    "SELECT id,state FROM compute_funding_reservations WHERE id=ANY($1::uuid[])",
    [[reservation_id, personal.reservation_id]],
  );
  expect(Object.fromEntries(rows.map(({ id, state }) => [id, state]))).toEqual({
    [reservation_id]: "settled",
    [personal.reservation_id]: "reserved",
  });
  expect(courseVmBinding((await getComputeVmById(f.vmId))!)).toEqual(personal);
});

it("reserves a new sponsored generation before scheduled restart and replays without another reservation", async () => {
  const deployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  process.env.COCALC_COMPUTE_DEPLOYMENT_ID = "restart-test";
  try {
    const f = await fixture();
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=NOW() WHERE id=$1",
      [f.vmId],
    );
    const vm = (await getComputeVmById(f.vmId))!;
    const operation = randomUUID();
    const prepared = await prepareCourseVmRestart(vm, operation, null);
    expect(prepared!.binding.resource_generation).toBe(2);
    expect(
      courseVmBinding((await getComputeVmById(vm.id))!).funding_epoch,
    ).toBe(f.binding.funding_epoch);
    const restarted = await requestScheduledVmState({
      vm,
      desired_state: "running",
      actor_kind: "owner",
      idempotency_key: operation,
      prepared_funding: prepared,
    });
    expect(courseVmBinding(restarted).funding_epoch).toBe(
      prepared!.binding.funding_epoch,
    );
    expect(restarted.stopped_at).toBeNull();
    expect(
      (
        await getPool().query(
          "SELECT generation,running_at FROM compute_vm_instances WHERE vm_id=$1",
          [vm.id],
        )
      ).rows,
    ).toEqual([{ generation: 2, running_at: null }]);
    expect(await prepareCourseVmRestart(vm, operation, null)).toBeUndefined();
    const {
      rows: [count],
    } = await getPool().query(
      "SELECT count(*)::int AS n FROM compute_funding_reservations WHERE resource_id=$1",
      [vm.id],
    );
    expect(count.n).toBe(2);
    await checkComputeVmFundingLocal({
      account_id: f.payer,
      binding: prepared!.binding,
      dispatch: true,
    });
    await meterCourseVm(restarted);
    const {
      rows: [previous],
    } = await getPool().query(
      "SELECT state FROM compute_funding_reservations WHERE id=$1",
      [f.binding.reservation_id],
    );
    expect(previous.state).toBe("settled");
  } finally {
    if (deployment == null) delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
  }
});

describe("once a VM that its owner continued has stopped", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const rate = { hourly_cost_usd: "0.02", pricing_snapshot: { stopped: true } };

  /** It runs on its owner's money, for 10 minutes so far. */
  async function takenOver(f: Fixture): Promise<void> {
    await switchVmPersonalFunding(f.opts);
    await getPool().query(
      `UPDATE compute_vms SET state='stopped',stopped_at=NOW(),
         metadata=jsonb_set(jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',clock_timestamp(),'total_bytes',0)),
           '{billing,stopped_rate}',$2) WHERE id=$1`,
      [f.vmId, rate],
    );
    await processVmPersonalFundingHandoffs();
    const vm = (await getComputeVmById(f.vmId))!;
    expect(courseVmBinding(vm).source.kind).toBe("personal");
    await requireCourseVmService(vm, true);
    await updateComputeInstance(vm, { running: true, ready: true });
    await getPool().query(
      `UPDATE compute_vms SET state='ready',ready_at=NOW(),
         metadata=jsonb_set(metadata,'{boot_storage_generation}',to_jsonb(instance_generation)) WHERE id=$1`,
      [f.vmId],
    );
    await elapse([f.payer, f.student], 10);
    await observeRunning(f.vmId);
    await meterCourseVm((await getComputeVmById(f.vmId))!);
  }

  async function stops(f: Fixture): Promise<Date> {
    const vm = (await getComputeVmById(f.vmId))!;
    const at = new Date();
    await updateComputeInstance(vm, { stopped: at });
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=$2 WHERE id=$1",
      [f.vmId, at],
    );
    return at;
  }

  const read = async (f: Fixture) => (await getComputeVmById(f.vmId))!;
  const reservations = async (f: Fixture) =>
    (
      await getPool().query(
        "SELECT state,pricing_snapshot->'meter' AS meter FROM compute_funding_reservations WHERE payer_account_id=$1",
        [f.student],
      )
    ).rows;
  const purchases = async (f: Fixture, host: string) =>
    (
      await getPool().query(
        `SELECT cost,cost_per_hour,period_start,period_end,tag FROM purchases
          WHERE account_id=$1 AND service='dedicated-host' AND description->>'host_id'=$2 ORDER BY period_start,id`,
        [f.student, host],
      )
    ).rows;

  /** closed charges for the VM, or for its volume */
  const charged = async (f: Fixture, host = f.vmId) =>
    (await purchases(f, host))
      .filter((r) => r.period_end)
      .reduce((n, r) => n + Number(r.cost), 0);

  it("it is an ordinary VM: its disk is charged from where the approval's part ends, once", async () => {
    const f = await fixture();
    await takenOver(f);
    // (not while it runs)
    await enforceComputeVmFunding();
    expect(courseVmBinding(await read(f)).source.kind).toBe("personal");
    await stops(f);
    await elapse([f.payer, f.student], 5 * 60);
    await enforceComputeVmFunding();
    const vm = await read(f);
    expect(vm.metadata.billing.course_funding).toBeUndefined();
    expect(publicVmFundingStatus(vm)).toBeUndefined();
    expect(vm).toMatchObject({
      state: "stopped",
      desired_state: "stopped",
      billing_state: "stopped",
      funding_mode: "account-prepaid",
    });
    expect(vm.metadata.pending_stop_settlement).toBeUndefined();
    const { ended_at } = vm.metadata.billing.past_course_funding;
    const rows = await purchases(f, f.vmId);
    const open = rows.filter((r) => r.period_end == null);
    expect(open).toHaveLength(1);
    expect(Number(open[0].cost_per_hour)).toBe(0.02);
    expect(open[0].period_start).toEqual(new Date(ended_at));
    // what the approval paid for ends there: 10 minutes at $6 an hour, and 5 hours
    // of its disk at 2 cents
    const paid = rows.filter((r) => r.period_end != null);
    expect(paid.length).toBeGreaterThan(0);
    for (const { period_end } of paid)
      expect(period_end.valueOf()).toBeLessThanOrEqual(Date.parse(ended_at));
    expect(await charged(f)).toBeCloseTo(1.1, 2);
    // and nothing is held any more
    expect((await reservations(f)).map((r) => r.state)).toEqual(["settled"]);
    const {
      rows: [hold],
    } = await getPool().query(
      "SELECT SUM(remaining_usd) AS held FROM account_funding_holds WHERE payer_account_id=$1",
      [f.student],
    );
    expect(Number(hold.held)).toBe(0);
    await processVmPersonalFundingHandoffs();
    expect(
      (await getVmPersonalFunding({ account_id: f.student, vm_id: f.vmId }))!,
    ).toMatchObject({ state: "cancelled", committed_usd: "0.0000000000" });
    // the next looks change nothing
    await enforceComputeVmFunding();
    await enqueueCourseFundingDeadlines();
    expect(await purchases(f, f.vmId)).toEqual(rows);
    expect((await read(f)).desired_state).toBe("stopped");
  });

  /** Until when the agreement charges the disk, and what for from the VM's stop on. */
  const diskPaidUntil = (vm: ComputeVmRow) =>
    courseVmBinding(vm).storage_delete_at;
  const hours = (from: Date, to: string) =>
    (Date.parse(to) - from.valueOf()) / 3600_000;

  it("the first look comes only after the time that the agreement pays the disk for: the usual charge begins there, not at that look", async () => {
    const f = await fixture();
    await takenOver(f);
    await stops(f);
    await elapse([f.payer, f.student], 80 * 60);
    const before = await read(f);
    const status = publicVmFundingStatus(before);
    expect(status).toMatchObject({ stopped_vm: "kept" });
    expect(status).not.toHaveProperty("storage_funded_until");
    const until = diskPaidUntil(before);
    expect(Date.parse(until)).toBeLessThan(Date.now() - 3600_000);
    // (the meter looked that late already, but nothing ended the agreement)
    await meterCourseVm(before);
    await enforceComputeVmFunding();
    const { ended_at } = (await read(f)).metadata.billing.past_course_funding;
    expect(new Date(ended_at)).toEqual(new Date(until));
    const open = (await purchases(f, f.vmId)).filter((r) => !r.period_end);
    expect(open.map((r) => r.period_start)).toEqual([new Date(until)]);
    // $1 for the run, and all of the disk until there: more than $1.40
    const disk = hours(before.stopped_at!, until) * 0.02;
    expect(disk).toBeGreaterThan(1.4);
    // (each charge is rounded to cents)
    expect(Math.abs((await charged(f)) - 1 - disk)).toBeLessThan(0.01);
    expect((await reservations(f)).map((r) => r.state)).toEqual(["settled"]);
  });

  it("a payer that doesn't answer until after that time: the end stays where the first look put it", async () => {
    const f = await fixture();
    await takenOver(f);
    await stops(f);
    await elapse([f.payer, f.student], 5 * 60);
    const spy = jest
      .spyOn(await payerApi(f.student), "settleComputeVmFunding")
      .mockRejectedValue(new Error("no answer"));
    await enforceComputeVmFunding();
    spy.mockRestore();
    const ended = async () => {
      const { stopped_at, metadata } = await read(f);
      const { course_funding, past_course_funding } = metadata.billing;
      return hours(
        stopped_at!,
        (course_funding ?? past_course_funding).ended_at,
      );
    };
    const first = await ended();
    expect(first).toBeCloseTo(5, 2);
    await elapse([f.payer, f.student], 80 * 60);
    await enforceComputeVmFunding();
    const vm = await read(f);
    expect(vm.metadata.billing.course_funding).toBeUndefined();
    expect(await ended()).toBeCloseTo(first, 5);
    const open = (await purchases(f, f.vmId)).filter((r) => !r.period_end);
    expect(open.map((r) => r.period_start)).toEqual([
      new Date(vm.metadata.billing.past_course_funding.ended_at),
    ]);
    expect(await charged(f)).toBeCloseTo(1.1, 2);
  });

  it("the end stays the same until the network use up to it is known", async () => {
    const f = await fixture("gcp");
    await takenOver(f);
    const stopped = await stops(f);
    const measured = (at: Date) =>
      getPool().query(
        `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',$2::text,'total_bytes',0)) WHERE id=$1`,
        [f.vmId, at.toISOString()],
      );
    await measured(stopped);
    await enforceComputeVmFunding();
    const { ended_at } = (await read(f)).metadata.billing.course_funding;
    expect(Date.parse(ended_at)).toBeGreaterThan(stopped.valueOf());
    await delay(20);
    await enforceComputeVmFunding();
    expect((await read(f)).metadata.billing.course_funding.ended_at).toBe(
      ended_at,
    );
    const [waiting] = await reservations(f);
    expect(waiting.state).not.toBe("settled");
    expect(waiting.meter.egress_finalized).toBe(false);
    await measured(new Date());
    await enforceComputeVmFunding();
    const vm = await read(f);
    expect(vm.metadata.billing.past_course_funding.ended_at).toBe(ended_at);
    const open = (await purchases(f, f.vmId)).filter((r) => !r.period_end);
    expect(open.map((r) => r.period_start)).toEqual([new Date(ended_at)]);
  });

  it.each([
    ["it runs", (_f: Fixture) => undefined],
    [
      "its stop is still owed",
      async (f: Fixture) => {
        await stops(f);
        await getPool().query(
          `UPDATE compute_vms SET metadata=metadata || '{"pending_stop_settlement":{}}' WHERE id=$1`,
          [f.vmId],
        );
      },
    ],
    [
      "its owner is switching it to another approval",
      async (f: Fixture) => {
        await stops(f);
        await getPool().query(
          `INSERT INTO compute_vm_personal_consents (id,payer_account_id,vm_id,operation_id,terms,review,state,version,approval_url,approval_expires_at)
           SELECT gen_random_uuid(),payer_account_id,vm_id,gen_random_uuid(),terms,review,'preparing',2,approval_url,approval_expires_at
             FROM compute_vm_personal_consents WHERE id=$1`,
          [f.consentId],
        );
      },
    ],
    [
      "... from another bay",
      async (f: Fixture) => {
        await stops(f);
        await getPool().query(
          `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,not_before,created_at,updated_at)
           VALUES ($1,'vm',$2,'personal_funding_handoff',$3,'{"result":{"state":"ready"}}','done',0,NOW(),NOW(),NOW())`,
          [randomUUID(), f.vmId, `handoff:${f.vmId}`],
        );
      },
    ],
    [
      "it is to be deleted",
      async (f: Fixture) => {
        await stops(f);
        await getPool().query(
          "UPDATE compute_vms SET desired_state='deleted' WHERE id=$1",
          [f.vmId],
        );
      },
    ],
  ])("not while %s", async (_name, prepare) => {
    const f = await fixture();
    await takenOver(f);
    await prepare(f);
    expect(await endPersonalVmFunding(f.vmId)).toBeUndefined();
    expect(
      (await read(f)).metadata.billing.course_funding.ended_at,
    ).toBeUndefined();
  });

  /** The course prepares a restart, and its worker is lost after it stored the request:
   * nothing is reserved for that yet. */
  const restartLost = async (f: Fixture) => {
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=NOW() WHERE id=$1",
      [f.vmId],
    );
    const lost = jest
      .spyOn(await payerApi(f.payer), "reserveComputeVmFunding")
      .mockRejectedValue(new Error("the worker is lost"));
    await expect(
      prepareCourseVmRestart(await read(f), randomUUID(), null),
    ).rejects.toThrow("the worker is lost");
    lost.mockRestore();
    const { request } = (await read(f)).metadata.billing.course_funding.restart;
    expect(request.account_id).toBe(f.payer);
    return request.funding_epoch as string;
  };

  /** It is still reserved, late: the payer answers although nobody waits for that. */
  const reservedLate = async (f: Fixture) => {
    // (takenOver() let 10 minutes pass, which the payer would refuse)
    await getPool().query(
      `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,past_course_funding,restart,request,requested_until}',to_jsonb($2::text)) WHERE id=$1`,
      [f.vmId, new Date(Date.now() + 25 * 60_000).toISOString()],
    );
    return await reserveComputeVmFundingLocal(
      (await read(f)).metadata.billing.past_course_funding.restart.request,
    );
  };
  const stateOf = async (id: string) =>
    (
      await getPool().query(
        "SELECT state FROM compute_funding_reservations WHERE id=$1",
        [id],
      )
    ).rows[0].state;
  /** ... and has expired since */
  const expired = async (id: string) =>
    await getPool().query(
      `UPDATE compute_funding_reservations SET pricing_snapshot=jsonb_set(pricing_snapshot,'{binding,stop_at}',to_jsonb($2::text)) WHERE id=$1`,
      [id, new Date(Date.now() - 1000).toISOString()],
    );
  const muchLater = () => {
    const later = Date.now() + 2 * 3600_000;
    jest.spyOn(restartClock, "now").mockImplementation(() => later);
  };

  describe("a restart that the course prepared and never applied", () => {
    /** without what changes with every write */
    const rest = ({ updated_at: _, metadata, ...vm }: ComputeVmRow) => {
      const { past_course_funding, ...billing } = metadata.billing;
      const { restart: __, ...past } = past_course_funding;
      return { ...vm, metadata: { ...metadata, billing }, past };
    };

    it("doesn't keep the agreement from ending, also if course funding is switched off", async () => {
      const f = await fixture();
      const epoch = await restartLost(f);
      await takenOver(f);
      await stops(f);
      try {
        mockCourseFundingOn = false;
        await enforceComputeVmFunding();
      } finally {
        mockCourseFundingOn = true;
      }
      const vm = await read(f);
      const { course_funding, past_course_funding } = vm.metadata.billing;
      expect(course_funding).toBeUndefined();
      expect(past_course_funding.restart.request.funding_epoch).toBe(epoch);
      expect(
        JSON.stringify(publicComputeVmMetadata(vm.metadata)),
      ).not.toContain(epoch);
      const open = (await purchases(f, f.vmId)).filter((r) => !r.period_end);
      expect(
        open.map((r) => [Number(r.cost_per_hour), r.period_start]),
      ).toEqual([[0.02, new Date(past_course_funding.ended_at)]]);
    });

    it("is released later if it is still reserved, and that changes nothing for its owner, who has started the VM again", async () => {
      const f = await fixture();
      const epoch = await restartLost(f);
      await takenOver(f);
      await stops(f);
      await enforceComputeVmFunding();
      await requestScheduledVmState({
        vm: await read(f),
        desired_state: "running",
        actor_kind: "owner",
        idempotency_key: randomUUID(),
      });
      expect(await read(f)).toMatchObject({
        state: "starting",
        desired_state: "running",
      });
      await getPool().query(
        "UPDATE compute_vms SET state='ready',ready_at=NOW(),stopped_at=NULL WHERE id=$1",
        [f.vmId],
      );
      await observeRunning(f.vmId);
      // (the worker opens the charge of a run that has begun)
      await handleComputeWork({
        id: randomUUID(),
        resource_kind: "vm",
        resource_id: f.vmId,
        action: "funding_transition",
        payload: { funding_mode: "account-prepaid" },
      } as any);
      await enforceComputeVmFunding();
      const running = async () =>
        (await purchases(f, f.vmId)).filter((r) => !r.period_end);
      expect((await running()).map((r) => Number(r.cost_per_hour))).toEqual([
        6,
      ]);

      // nothing is reserved yet: it isn't forgotten
      muchLater();
      await releaseAbandonedCourseRestarts();
      const before = await read(f);
      expect(
        before.metadata.billing.past_course_funding.restart.request
          .funding_epoch,
      ).toBe(epoch);
      const paid = await purchases(f, f.vmId);

      const { reservation_id } = await reservedLate(f);
      await releaseAbandonedCourseRestarts();
      // (the payer refuses it as long as it hasn't expired)
      expect(await stateOf(reservation_id)).toBe("reserved");
      await expired(reservation_id);
      const settled = jest.spyOn(
        await payerApi(f.payer),
        "settleComputeVmFunding",
      );
      await releaseAbandonedCourseRestarts();
      expect(await stateOf(reservation_id)).toBe("settled");
      expect(settled).toHaveBeenCalledTimes(1);
      const vm = await read(f);
      expect(vm.metadata.billing.past_course_funding.restart).toBeUndefined();
      expect(rest(vm)).toEqual(rest(before));
      expect(await purchases(f, f.vmId)).toEqual(paid);
      await releaseAbandonedCourseRestarts();
      expect(settled).toHaveBeenCalledTimes(1);
    });

    it("is released after the end of the agreement, and the answer to that is lost: the next pass does it", async () => {
      const f = await fixture();
      await restartLost(f);
      await takenOver(f);
      await stops(f);
      await enforceComputeVmFunding();
      const { reservation_id } = await reservedLate(f);
      await expired(reservation_id);
      muchLater();
      const api = await payerApi(f.payer);
      const settle = api.settleComputeVmFunding;
      const spy = jest
        .spyOn(api, "settleComputeVmFunding")
        .mockImplementation(async (opts) => {
          await settle(opts);
          throw new Error("the answer is lost");
        });
      const stored = async () =>
        (await read(f)).metadata.billing.past_course_funding.restart;
      await releaseAbandonedCourseRestarts();
      spy.mockRestore();
      expect(await stateOf(reservation_id)).toBe("settled");
      expect(await stored()).toBeDefined();
      await releaseAbandonedCourseRestarts();
      expect(await stored()).toBeUndefined();
      expect(await stateOf(reservation_id)).toBe("settled");
    });

    it("the agreement ends while the payer answers to the release", async () => {
      const f = await fixture();
      await restartLost(f);
      const { restart } = (await read(f)).metadata.billing.course_funding;
      const { reservation_id } = await reserveComputeVmFundingLocal(
        restart.request,
      );
      await takenOver(f);
      await stops(f);
      await expired(reservation_id);
      muchLater();
      const api = await payerApi(f.payer);
      const settle = api.settleComputeVmFunding;
      const spy = jest
        .spyOn(api, "settleComputeVmFunding")
        .mockImplementation(async (opts) => {
          const result = await settle(opts);
          if (opts.release_undispatched) {
            spy.mockRestore();
            expect(await endPersonalVmFunding(f.vmId)).toBeDefined();
          }
          return result;
        });
      await releaseAbandonedCourseRestarts();
      const { course_funding, past_course_funding } = (await read(f)).metadata
        .billing;
      expect(course_funding).toBeUndefined();
      expect(past_course_funding.ended_at).toBeDefined();
      expect(past_course_funding.restart).toBeUndefined();
      expect(await stateOf(reservation_id)).toBe("settled");
    });
  });

  it("a course's VM stays the course's", async () => {
    const f = await fixture();
    await getPool().query(
      "UPDATE compute_vms SET state='stopped',desired_state='stopped',stopped_at=NOW() WHERE id=$1",
      [f.vmId],
    );
    await enforceComputeVmFunding();
    expect(await endPersonalVmFunding(f.vmId)).toBeUndefined();
    const { source, ended_at } = (await read(f)).metadata.billing
      .course_funding;
    expect(source.kind).toBe("course");
    expect(ended_at).toBeUndefined();
  });

  it("not before the course's part is settled too", async () => {
    const f = await fixture();
    await takenOver(f);
    await stops(f);
    const api = await payerApi(f.payer);
    const settle = api.settleComputeVmFunding;
    const spy = jest
      .spyOn(api, "settleComputeVmFunding")
      .mockImplementation(async (opts) => {
        const result = await settle(opts);
        return opts.account_id === f.payer
          ? { ...result, committed_usd: "0.5" }
          : result;
      });
    expect(await endPersonalVmFunding(f.vmId)).toBeUndefined();
    expect(courseVmBinding(await read(f)).source.kind).toBe("personal");
    spy.mockRestore();
    expect(await endPersonalVmFunding(f.vmId)).toBeDefined();
  });

  it.each(["stops", "is deleted"])(
    "its home volume, moved with it, is an ordinary one too when the VM %s",
    async (how) => {
      const f = await fixtureWithHome();
      await takenOver(f);
      const volume = async () => (await getComputeVolumeById(f.volumeId))!;
      await requireCourseVolumeService(await volume(), true);
      await meterCourseVolume(await volume());
      // (not while its VM runs)
      expect(await endPersonalVolumeFunding(f.volumeId)).toBe(false);
      expect(
        (await volume()).metadata.billing.course_funding.ended_at,
      ).toBeUndefined();
      const stopped = await stops(f);
      if (how === "stops") {
        // (its VM isn't an ordinary one yet)
        expect(await endPersonalVolumeFunding(f.volumeId)).toBe(false);
        await elapse([f.payer, f.student], 2);
        expect(await endPersonalVmFunding(f.vmId)).toBeUndefined();
        await getPool().query(
          `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{billing,egress}',jsonb_build_object('metered_through_at',$2::text,'total_bytes',0)) WHERE id=$1`,
          [f.vmId, new Date().toISOString()],
        );
        expect(await endPersonalVmFunding(f.vmId)).toBeDefined();
      } else {
        await getPool().query(
          "UPDATE compute_vms SET home_volume_id=NULL,desired_state='deleted',deleted_at=$2 WHERE id=$1",
          [f.vmId, stopped],
        );
      }
      await enforceComputeVolumeFunding();
      const row = await volume();
      expect(row.metadata.billing.course_funding).toBeUndefined();
      expect(publicVolumeFundingStatus(row)).toBeUndefined();
      expect(row).toMatchObject({
        desired_state: "ready",
        state: "ready",
        funding_mode: "account-prepaid",
      });
      const { ended_at } = row.metadata.billing.past_course_funding;
      // its charge begins there, however late it is opened
      await delay(20);
      await enforceComputeVolumeFunding();
      const { rows: queued } = await getPool().query(
        "SELECT * FROM compute_resource_work WHERE resource_id=$1 AND state='queued'",
        [f.volumeId],
      );
      expect(queued.map((w) => w.action)).toEqual(["funding_transition"]);
      await handleComputeWork(queued[0]);
      const open = (await purchases(f, f.volumeId)).filter(
        (r) => !r.period_end,
      );
      expect(open.map((r) => r.period_start)).toEqual([new Date(ended_at)]);
      expect(Number(open[0].cost_per_hour)).toBe(0.01);
      expect((await volume()).billing_state).toBe("storage");
      expect((await reservations(f)).map((r) => r.state)).toContain("settled");
    },
  );

  it("its home volume's first look comes only after its paid time: its usual charge begins there", async () => {
    const f = await fixtureWithHome();
    await takenOver(f);
    const volume = async () => (await getComputeVolumeById(f.volumeId))!;
    await requireCourseVolumeService(await volume(), true);
    await stops(f);
    await elapse([f.payer, f.student], 80 * 60);
    await networkMeasured(f);
    expect(await endPersonalVmFunding(f.vmId)).toBeDefined();
    const until = courseVolumeBinding(await volume()).storage_delete_at;
    expect(Date.parse(until)).toBeLessThan(Date.now() - 3600_000);
    expect(await endPersonalVolumeFunding(f.volumeId)).toBe(true);
    const { past_course_funding, funding_since } = (await volume()).metadata
      .billing;
    expect(new Date(past_course_funding.ended_at)).toEqual(new Date(until));
    expect(new Date(funding_since)).toEqual(new Date(until));
    // (a cent an hour since it was taken over, before the 10 minutes of the run)
    const all = hours(new Date(past_course_funding.started_at), until) * 0.01;
    expect(all).toBeGreaterThan(0.7);
    expect(Math.abs((await charged(f, f.volumeId)) - all)).toBeLessThan(0.01);
  });

  it("its home volume can't grow or change its lane while its agreement ends", async () => {
    const f = await fixtureWithHome();
    await takenOver(f);
    const volume = async () => (await getComputeVolumeById(f.volumeId))!;
    await requireCourseVolumeService(await volume(), true);
    await stops(f);
    await getPool().query(
      "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,ended_at}',to_jsonb(NOW())) WHERE id=$1",
      [f.volumeId],
    );
    const before = await volume();
    await expect(
      reserveCourseVolumeGrowth(before, {
        operation_id: randomUUID(),
        expected_funding_version: courseVolumeBinding(before).funding_epoch,
        size_gb: before.size_gb + 10,
        rate: {
          hourly_cost_usd: "0.02",
          pricing_snapshot: { provider: "gcp" },
        },
      }),
    ).rejects.toThrow("covers the current disk size only");
    await expect(
      setVolumeFundingMode({
        account_id: f.student,
        id_or_name: f.volumeId,
        funding_mode: "account-postpaid",
        idempotency_key: randomUUID(),
      }),
    ).rejects.toThrow("require separately approved personal terms");
    expect(await volume()).toEqual(before);
  });

  // (as the worker does it)
  const networkMeasured = async (f: Fixture) => {
    const vm = await read(f);
    await meterCourseVmEgress(vm, {
      bytes: 0,
      start: new Date(vm.metadata.billing.egress.metered_through_at),
      end: new Date(),
      finalize: true,
    });
  };

  // What is left of it is charged once, whatever is known at the deletion.
  describe("the last stretch before a deletion", () => {
    interface Deleted {
      f: { payer: string; student: string };
      /** the VM or the volume */
      id: string;
      table: "compute_vms" | "compute_volumes";
      usd_per_hour: number;
      /** one try of the usual pass */
      end: () => Promise<unknown>;
      meter: () => Promise<unknown>;
    }
    const kinds: Record<string, () => Promise<Deleted>> = {
      "a VM's own disk": async () => {
        const f = await fixture();
        await takenOver(f);
        await stops(f);
        const end = async () => await endPersonalVmFunding(f.vmId);
        return {
          f,
          id: f.vmId,
          table: "compute_vms",
          usd_per_hour: 0.02,
          end,
          meter: async () => await meterCourseVm(await read(f), true),
        };
      },
      "a disk that came with a VM": async () => {
        const f = await fixtureWithHome();
        await takenOver(f);
        await requireCourseVolumeService(
          (await getComputeVolumeById(f.volumeId))!,
          true,
        );
        const stopped = await stops(f);
        await getPool().query(
          "UPDATE compute_vms SET home_volume_id=NULL,desired_state='deleted',state='deleted',deleted_at=$2 WHERE id=$1",
          [f.vmId, stopped],
        );
        return keptVolume(f);
      },
      "a disk kept without a VM": async () => keptVolume(await keptAlone()),
    };
    const keptVolume = (f: {
      payer: string;
      student: string;
      volumeId: string;
    }): Deleted => ({
      f,
      id: f.volumeId,
      table: "compute_volumes",
      usd_per_hour: 0.01,
      end: async () => {
        await enqueueCourseVolumeDeadlines();
        await endPersonalVolumeFunding(f.volumeId);
      },
      meter: async () =>
        await meterCourseVolume((await getComputeVolumeById(f.volumeId))!),
    });
    const pass = async ({ f }: Deleted, hoursLater: number) =>
      await elapse([f.payer, f.student], hoursLater * 60);
    const row = async ({ id, table }: Deleted) =>
      (await getPool().query(`SELECT * FROM ${table} WHERE id=$1`, [id]))
        .rows[0];
    /** The provider has deleted it, and its work is done, which doesn't wait for a
     * payer. */
    const remove = async ({ id, table, meter }: Deleted) => {
      await getPool().query(
        `UPDATE ${table} SET desired_state='deleted',state='deleted',deleted_at=clock_timestamp() WHERE id=$1`,
        [id],
      );
      await getPool().query(
        "UPDATE compute_resource_work SET state='done' WHERE resource_id=$1",
        [id],
      );
      await meter().catch(() => {});
    };
    /** The maintenance passes. (Each takes a few resources at a time.) */
    const maintain = async () => {
      for (let n = 0; n < 4; n += 1) {
        await recoverTerminalCourseVmFunding();
        await recoverTerminalCourseVolumeFunding();
        await closeDeletedComputeVmBilling();
        await closeDeletedComputeVolumeBilling();
      }
    };
    const ledger = async ({ f, id }: Deleted) =>
      (
        await getPool().query(
          `SELECT cost,period_start,period_end,tag LIKE 'course-compute:%' AS agreed FROM purchases
            WHERE account_id=$1 AND service='dedicated-host' AND description->>'host_id'=$2 ORDER BY period_start,id`,
          [f.student, id],
        )
      ).rows;
    /** without what the agreement charged */
    const usual = async (d: Deleted) =>
      (await ledger(d)).filter((r) => !r.agreed);
    const silent = async ({ f }: Deleted) =>
      jest
        .spyOn(await payerApi(f.student), "settleComputeVmFunding")
        .mockRejectedValue(new Error("no answer"));
    const paidUntil = async (d: Deleted) =>
      (await row(d)).metadata.billing.course_funding.binding.storage_delete_at;

    /** Charged once from `since` to the deletion, and nothing is held or owed. */
    const charged = async (d: Deleted, since: string) => {
      const { deleted_at, billing_state, metadata } = await row(d);
      expect(billing_state).toBe("closed");
      expect(metadata.billing.course_funding).toBeUndefined();
      const all = await ledger(d);
      const [last, ...more] = await usual(d);
      expect(more).toEqual([]);
      expect(last.period_start).toEqual(new Date(since));
      expect(last.period_end).toEqual(deleted_at);
      const usd = hours(last.period_start, last.period_end) * d.usd_per_hour;
      expect(usd).toBeGreaterThan(0.02);
      expect(Math.abs(Number(last.cost) - usd)).toBeLessThan(0.0051);
      const { rows } = await getPool().query(
        "SELECT DISTINCT state FROM compute_funding_reservations WHERE resource_id=$1",
        [d.id],
      );
      expect(rows).toEqual([{ state: "settled" }]);
      // the same again, also by two at once
      await maintain();
      await Promise.all([maintain(), maintain()]);
      expect(await ledger(d)).toEqual(all);
    };

    describe.each(Object.keys(kinds))("%s", (kind) => {
      it("nothing had ended the agreement until after what it pays for", async () => {
        const d = await kinds[kind]();
        await pass(d, 80);
        const since = await paidUntil(d);
        await remove(d);
        await maintain();
        await charged(d, since);
      }, 60_000);

      it("two passes at once make that charge", async () => {
        const d = await kinds[kind]();
        await pass(d, 80);
        const since = await paidUntil(d);
        const read = await row(d);
        await remove(d);
        await Promise.all([maintain(), maintain()]);
        await maintain();
        await charged(d, since);
        // (one that read it before the other ended the agreement)
        if (d.table === "compute_volumes")
          await expect(meterCourseVolume(read)).resolves.toBeUndefined();
      }, 60_000);

      it("the agreement was settled, and the answer to that was lost", async () => {
        const d = await kinds[kind]();
        await pass(d, 5);
        const api = await payerApi(d.f.student);
        const settle = api.settleComputeVmFunding;
        const spy = jest
          .spyOn(api, "settleComputeVmFunding")
          .mockImplementation(async (opts) => {
            await settle(opts);
            throw new Error("the answer is lost");
          });
        await d.end().catch(() => {});
        spy.mockRestore();
        await pass(d, 5);
        const { ended_at } = (await row(d)).metadata.billing.course_funding;
        await remove(d);
        await maintain();
        await charged(d, ended_at);
      }, 60_000);

      it("its end was stored, and then the payer didn't answer: the agreement pays until there, not until the deletion", async () => {
        const d = await kinds[kind]();
        await pass(d, 5);
        const spy = await silent(d);
        await d.end().catch(() => {});
        spy.mockRestore();
        await pass(d, 5);
        const { ended_at } = (await row(d)).metadata.billing.course_funding;
        await remove(d);
        await maintain();
        await charged(d, ended_at);
        const { rows } = await getPool().query(
          `SELECT pricing_snapshot->'meter' AS meter FROM compute_funding_reservations
            WHERE resource_id=$1 AND payer_account_id=$2`,
          [d.id, d.f.student],
        );
        expect(rows.map(({ meter }) => new Date(meter.stopped_until))).toEqual([
          new Date(ended_at),
        ]);
      }, 60_000);

      it("the payer doesn't answer: it is deleted all the same, and charged up to there later", async () => {
        const d = await kinds[kind]();
        await pass(d, 80);
        const spy = await silent(d);
        const before = await ledger(d);
        await remove(d);
        await maintain();
        expect(await ledger(d)).toEqual(before);
        spy.mockRestore();
        await delay(50);
        await maintain();
        const { ended_at } = (await row(d)).metadata.billing
          .past_course_funding;
        await charged(d, ended_at);
      }, 60_000);

      it("deleted while the agreement still pays for it: nothing else is charged", async () => {
        const d = await kinds[kind]();
        await pass(d, 5);
        await remove(d);
        await maintain();
        expect((await row(d)).billing_state).toBe("closed");
        expect(await usual(d)).toEqual([]);
      }, 60_000);

      it("with an earlier approval nothing is charged after what the agreement pays for", async () => {
        const d = await kinds[kind]();
        await getPool().query(
          `UPDATE ${d.table} SET metadata=metadata #- '{billing,course_funding,stopped_vm}'
            #- '{billing,course_funding,with_vm}' #- '{billing,course_funding,alone}' WHERE id=$1`,
          [d.id],
        );
        await pass(d, 80);
        await remove(d);
        await maintain();
        expect((await row(d)).billing_state).toBe("closed");
        expect(await usual(d)).toEqual([]);
      }, 60_000);
    });

    it.each([
      ["its owner is charged for the last stretch", "kept"],
      ["with an earlier approval nothing is charged for it", undefined],
    ])(
      "a course's restart was never applied or reserved: %s",
      async (_what, stopped_vm) => {
        const f = await fixture();
        await restartLost(f);
        await takenOver(f);
        if (!stopped_vm)
          await getPool().query(
            "UPDATE compute_vms SET metadata=metadata #- '{billing,course_funding,stopped_vm}' WHERE id=$1",
            [f.vmId],
          );
        await stops(f);
        const d: Deleted = {
          f,
          id: f.vmId,
          table: "compute_vms",
          usd_per_hour: 0.02,
          end: async () => await endPersonalVmFunding(f.vmId),
          meter: async () => await meterCourseVm(await read(f), true),
        };
        await pass(d, 80);
        const since = await paidUntil(d);
        await remove(d);
        await releaseAbandonedCourseRestarts();
        await maintain();
        if (stopped_vm) await charged(d, since);
        else {
          expect((await row(d)).billing_state).toBe("closed");
          expect(await usual(d)).toEqual([]);
        }
      },
      60_000,
    );

    it("a VM whose network use is charged: not before that is known up to the end of the agreement", async () => {
      const f = await fixture("gcp");
      await takenOver(f);
      await stops(f);
      const d: Deleted = {
        f,
        id: f.vmId,
        table: "compute_vms",
        usd_per_hour: 0.02,
        end: async () => undefined,
        meter: async () => await meterCourseVm(await read(f), true),
      };
      await pass(d, 80);
      const since = await paidUntil(d);
      await remove(d);
      await maintain();
      expect(await usual(d)).toEqual([]);
      await networkMeasured(f);
      await maintain();
      await charged(d, since);
    }, 60_000);
  });

  // Its owner agreed to a limit, and to charges that end with it.
  describe("whose owner approved an earlier text", () => {
    const orders = {
      "approved before the upgrade, and applied after it": {
        before: async (f: Fixture) => {
          await getPool().query(
            "UPDATE compute_vm_personal_consents SET terms=terms-'stopped_vm' WHERE id=$1",
            [f.consentId],
          );
        },
        after: async (_f: Fixture) => {},
      },
      // (that version wrote no marks at all)
      "approved and applied before the upgrade": {
        before: async (_f: Fixture) => {},
        after: async (f: Fixture) => {
          await getPool().query(
            "UPDATE compute_vms SET metadata=metadata#-'{billing,course_funding,stopped_vm}' WHERE id=$1",
            [f.vmId],
          );
          await getPool().query(
            "UPDATE compute_volumes SET metadata=metadata#-'{billing,course_funding,with_vm}' WHERE owner_account_id=$1",
            [f.student],
          );
        },
      },
    };
    const sweep = async () => {
      await enforceComputeVmFunding();
      await enqueueCourseFundingDeadlines();
      await enforceComputeVolumeFunding();
      await enqueueCourseVolumeDeadlines();
    };

    it.each(Object.keys(orders))(
      "%s: nothing is charged after the time in it, and nothing deletes the VM or its volume",
      async (order) => {
        const f = await fixtureWithHome();
        await getPool().query(
          "UPDATE compute_vms SET created_at=NOW() WHERE id=$1",
          [f.vmId],
        );
        await orders[order].before(f);
        await takenOver(f);
        await orders[order].after(f);
        const volume = async () => (await getComputeVolumeById(f.volumeId))!;
        await requireCourseVolumeService(await volume(), true);
        const stopped = await stops(f);
        await elapse([f.payer, f.student], 5 * 60);
        await networkMeasured(f);
        await sweep();
        expect(await endPersonalVmFunding(f.vmId)).toBeUndefined();
        expect(await endPersonalVolumeFunding(f.volumeId)).toBe(false);
        for (const row of [await read(f), await volume()]) {
          expect(row.metadata.billing.course_funding.binding.source.kind).toBe(
            "personal",
          );
          expect(row.metadata.billing.course_funding.ended_at).toBeUndefined();
        }
        const { funding_epoch, binding } = (await read(f)).metadata.billing
          .course_funding;
        expect(publicVmFundingStatus(await read(f))).toMatchObject({
          storage_funded_until: binding.storage_delete_at,
        });
        const total = async () =>
          (await charged(f)) + (await charged(f, f.volumeId));
        expect(await total()).toBeGreaterThan(1.1);

        await elapse([f.payer, f.student], 80 * 60);
        await networkMeasured(f);
        await sweep();
        const paid = await total();
        const paidVolume = await charged(f, f.volumeId);
        const disk =
          72.5 * 0.02 + // (at most: the end of the last authorization, and 72 hours)
          73 * 0.01;
        expect(paid).toBeLessThan(1 + disk);
        for (const row of [await read(f), await volume()]) {
          expect(row.desired_state).not.toBe("deleted");
          expect(row.state).not.toBe("deleting");
        }
        const { rows: deletions } = await getPool().query(
          "SELECT 1 FROM compute_resource_work WHERE resource_id=ANY($1::uuid[]) AND action IN ('delete','delete_volume')",
          [[f.vmId, f.volumeId]],
        );
        expect(deletions).toEqual([]);
        // nothing is held on their account any more, and nothing is charged later
        const {
          rows: [hold],
        } = await getPool().query(
          "SELECT SUM(remaining_usd) AS held FROM account_funding_holds WHERE payer_account_id=$1",
          [f.student],
        );
        expect(Number(hold.held)).toBe(0);
        await elapse([f.payer, f.student], 24 * 60);
        await networkMeasured(f);
        await sweep();
        expect(await total()).toBe(paid);
        for (const host of [f.vmId, f.volumeId])
          for (const { period_end } of await purchases(f, host))
            expect(period_end).not.toBeNull();

        // admins are told, and the clock of a course's disks doesn't run for them
        const listed = (await listRetainedCourseStorage()).filter(
          ({ owner_account_id }) => owner_account_id === f.student,
        );
        expect(listed.map((r) => [r.kind, r.id]).sort()).toEqual([
          ["VM", f.vmId],
          ["Volume", f.volumeId],
        ]);
        for (const r of listed)
          expect(r.problems).toEqual([
            expect.stringContaining("warn them before you delete it"),
          ]);
        expect((await read(f)).stopped_at!.valueOf()).toBeLessThan(
          stopped.valueOf(),
        );

        // its owner approves again, with the new text. That is for both, so neither
        // is shown with a time at which it is deleted.
        const review = await reviewPersonalVmFundingOnBay(f.student, {
          ...f.terms,
          expected_funding_version: funding_epoch,
          stopped_vm: "kept",
        });
        expect(review.home_volumes).toMatchObject([
          { id: f.volumeId, funding_action: "switch" },
        ]);
        expect(review.home_volumes[0]).not.toHaveProperty("charged_until");
        const consent_id = randomUUID();
        await getPool().query(
          `INSERT INTO compute_vm_personal_consents (id,payer_account_id,vm_id,operation_id,terms,review,state,version,approval_url,approval_expires_at)
           SELECT $2,payer_account_id,vm_id,gen_random_uuid(),$3,review,'approved',2,approval_url,approval_expires_at
             FROM compute_vm_personal_consents WHERE id=$1`,
          [
            f.consentId,
            consent_id,
            {
              ...f.terms,
              expected_funding_version: funding_epoch,
              stopped_vm: "kept",
            },
          ],
        );
        await getPool().query(
          "UPDATE compute_vm_personal_consents SET review=$2 WHERE id=$1",
          [consent_id, review],
        );
        await switchVmPersonalFunding({
          ...f.opts,
          consent_id,
          expected_funding_version: funding_epoch,
          operation_id: randomUUID(),
        });
        await networkMeasured(f);
        await processVmPersonalFundingHandoffs();
        expect((await read(f)).metadata.billing.course_funding).toMatchObject({
          source: { consent_id },
          stopped_vm: "kept",
        });
        expect(
          (await listRetainedCourseStorage()).filter(
            ({ owner_account_id }) => owner_account_id === f.student,
          ),
        ).toEqual([]);
        // the volume moved with it again, so that the VM can start
        expect((await volume()).metadata.billing.course_funding).toMatchObject({
          source: { consent_id },
          with_vm: f.vmId,
        });
        await requireCourseVolumeService(await volume(), true);
        // it is charged again from then on, and not for the time before
        await elapse([f.payer, f.student], 3 * 60);
        await meterCourseVolume(await volume());
        const again = (await charged(f, f.volumeId)) - paidVolume;
        expect(Math.abs(again - 3 * 0.01)).toBeLessThan(0.01);
      },
      60_000,
    );

    // (as "Retain with my credit" of an earlier version left it)
    it("a volume that has an earlier approval of its own keeps it, and is shown with the end of its charges, not with a deletion", async () => {
      const f = await fixtureWithPersonalHome();
      const until = "2020-01-04T12:00:00.000Z";
      const consent_id = randomUUID();
      const source = { kind: "personal", consent_id };
      const mark = async (more: object) =>
        await getPool().query(
          "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding}',$2) WHERE id=$1",
          [
            f.volumeId,
            {
              source,
              funding_epoch: consent_id,
              binding: {
                source,
                payer_account_id: f.student,
                owner_account_id: f.student,
                owning_bay_id: getConfiguredBayId(),
                resource_kind: "compute-volume",
                resource_id: f.volumeId,
                resource_generation: 1,
                reservation_id: randomUUID(),
                funding_epoch: consent_id,
                lane: "prepaid",
                stop_at: "2020-01-01T12:00:00.000Z",
                storage_delete_at: until,
              },
              ...more,
            },
          ],
        );
      const shown = async () =>
        (
          await previewVmPersonalFunding({
            account_id: f.student,
            terms: f.terms,
          })
        ).home_volumes![0];
      await mark({ alone: "kept" });
      expect(await shown()).toMatchObject({ funding_action: "preserve" });
      for (const time of ["charged_until", "storage_delete_at"])
        expect(await shown()).not.toHaveProperty(time);
      for (const earlier of [{ alone: true }, {}]) {
        await mark(earlier);
        expect(await shown()).toMatchObject({
          funding_action: "preserve",
          charged_until: until,
        });
        expect(await shown()).not.toHaveProperty("storage_delete_at");
      }

      // a review that was approved before the upgrade has the same time under its old
      // name: that is no change. Another time is.
      const { charged_until: _, ...volume } = (
        await reviewPersonalVmFundingOnBay(f.student, f.terms)
      ).home_volumes[0];
      const approved = async (storage_delete_at: string) =>
        await getPool().query(
          "UPDATE compute_vm_personal_consents SET review=$2 WHERE id=$1",
          [f.consentId, { home_volumes: [{ ...volume, storage_delete_at }] }],
        );
      await approved("2020-01-05T12:00:00.000Z");
      await expect(switchVmPersonalFunding(f.opts)).rejects.toThrow(
        "Home volume quote changed",
      );
      await approved(until);
      await switchVmPersonalFunding(f.opts);
    });

    it("an approval with the earlier text leaves the volume of the one before as it is", async () => {
      const f = await fixtureWithHome();
      await orders["approved before the upgrade, and applied after it"].before(
        f,
      );
      await takenOver(f);
      const { funding_epoch } = (await read(f)).metadata.billing.course_funding;
      const { stopped_vm: _, ...earlier } = {
        ...f.terms,
        expected_funding_version: funding_epoch,
      };
      const action = async (terms) =>
        (await reviewPersonalVmFundingOnBay(f.student, terms)).home_volumes[0]
          .funding_action;
      expect(await action(earlier)).toBe("preserve");
      expect(await action({ ...earlier, stopped_vm: "kept" })).toBe("switch");
      // (one that was approved with the new text goes on by itself: it is an ordinary
      //  volume as soon as its VM has another approval)
      await getPool().query(
        "UPDATE compute_volumes SET metadata=jsonb_set(metadata,'{billing,course_funding,with_vm}',to_jsonb($2::text)) WHERE id=$1",
        [f.volumeId, f.vmId],
      );
      expect(await action({ ...earlier, stopped_vm: "kept" })).toBe("preserve");
    });

    it("such terms can't be reviewed or approved any more", async () => {
      const f = await fixture();
      const { stopped_vm: _kept, ...terms } = f.terms;
      const changed = "has changed. Reload the page";
      await expect(
        previewVmPersonalFunding({ account_id: f.student, terms }),
      ).rejects.toThrow(changed);
      initVmPersonalFundingApprovalHandler();
      const handler = getVmPersonalFundingApprovalHandler();
      const opts = {
        payer_account_id: f.student,
        terms: { ...terms, kind: "personalVMfallback" as const },
      };
      await expect(handler.resolveReview(opts as any)).rejects.toThrow(changed);
      await expect(handler.apply(opts as any)).rejects.toThrow(changed);
      const {
        rows: [{ state, version }],
      } = await getPool().query(
        "SELECT state,version FROM compute_vm_personal_consents WHERE id=$1",
        [f.consentId],
      );
      expect([state, Number(version)]).toEqual(["approved", 2]);
    });
  });
});
