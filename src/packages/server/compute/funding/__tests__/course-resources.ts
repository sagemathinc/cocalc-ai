/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Course VMs and volumes in the real database, for tests of what happens when
// their funding ends. Those tests mock the policy source and the settings.

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getComputeVmById } from "../../db";
import { getComputeVolumeById } from "../../volume-db";
import { withFundingAccountTransaction } from "../backing";
import { createCourseFundingPoolInTransaction } from "../pools";
import {
  enforceCourseVmFunding,
  enqueueCourseFundingDeadlines,
  meterCourseVm,
  queueCourseVmEnforcement,
  requireCourseVmService,
  reserveCourseVmLaunch,
} from "../vm-funding";
import {
  enforceCourseVolumeFunding,
  enqueueCourseVolumeDeadlines,
  requireCourseVolumeService,
  reserveCourseVolume,
} from "../volume-funding";
import { elapse } from "./elapse";
import { setPolicy } from "./policy-source";
import { fundingResourceFixtures } from "./resource-fixtures";

export const HOUR = 60;
export const RUN = 0.2;
export const STORAGE = 0.1; // charged per hour, stopped
export const PROVIDER = 0.08; // what the site itself pays

const fixtures = fundingResourceFixtures();
const owners: string[] = [];

export async function cleanupCourseResources() {
  await fixtures.cleanup();
  for (const table of [
    "compute_vms",
    "compute_volumes",
    "compute_course_retentions",
    "compute_resource_events",
  ])
    await getPool().query(
      `DELETE FROM ${table} WHERE owner_account_id=ANY($1::uuid[])`,
      [owners],
    );
}

export async function course(amount_usd = "20") {
  const payer = randomUUID();
  const student = randomUUID();
  fixtures.add(payer, student);
  owners.push(student);
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1),($2)", [
    payer,
    student,
  ]);
  await getPool().query(
    "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,-100,'credit',NOW())",
    [payer],
  );
  setPolicy(student, { can_create_hosts: false });
  const allocation = await withFundingAccountTransaction(payer, (db) =>
    createCourseFundingPoolInTransaction(db, {
      payer_account_id: payer,
      operation_id: randomUUID(),
      terms: {
        course_project_id: randomUUID(),
        course_instance_id: randomUUID(),
        currency: "USD",
        lane: "prepaid",
        amount_usd,
        allow_overcommit: false,
        starts_at: new Date(Date.now() - 1000).toISOString(),
        ends_at: new Date(Date.now() + 86400_000).toISOString(),
        recipients: [{ beneficiary_account_id: student, amount_usd }],
      },
    }),
  );
  const source = {
    kind: "course" as const,
    pool_id: allocation.pool.id,
    grant_id: allocation.grants[0].id,
    payer_account_id: payer,
  };
  return { payer, student, source };
}

const stoppedRate = {
  hourly_cost_usd: `${STORAGE}`,
  provider_hourly_cost_usd: `${PROVIDER}`,
  pricing_snapshot: {},
};

/** A course VM that has just started. */
export async function vmFixture(
  provider: "gcp" | "nebius" = "nebius",
  c?: Awaited<ReturnType<typeof course>>,
) {
  c ??= await course();
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_vms (id,owner_account_id,owning_bay_id,name,public_hostname,bootstrap_revision,provider,region,instance_generation,stop_generation,
      state,desired_state,boot_disk_id,metadata,effective_pricing_model,desired_pricing_model,created_at)
    VALUES ($1,$2,$3,'kept-vm',$1::uuid::text || '.example',2,$4,'region',1,1,'ready','running','disk',$5,'on_demand','on_demand',NOW())`,
    [
      id,
      c.student,
      getConfiguredBayId(),
      provider,
      {
        billing: {
          course_funding: {
            source: c.source,
            funding_epoch: randomUUID(),
            retention_agreement: { version: 2 },
          },
          running_rates: {
            on_demand: { hourly_cost_usd: `${RUN}`, pricing_snapshot: {} },
          },
          stopped_rate: stoppedRate,
        },
      },
    ],
  );
  const read = async () => (await getComputeVmById(id))!;
  await requireCourseVmService(await reserveCourseVmLaunch(await read()), true);
  await getPool().query(
    "INSERT INTO compute_vm_instances (id,vm_id,generation,running_at) VALUES ($1,$2,1,clock_timestamp())",
    [randomUUID(), id],
  );
  await getPool().query(
    "UPDATE compute_vms SET ready_at=clock_timestamp() WHERE id=$1",
    [id],
  );
  return {
    ...c,
    id,
    kind: "vm",
    read,
    sweep: async () => {
      // (as the worker does)
      await enqueueCourseFundingDeadlines();
      const vm = await read();
      const action = await enforceCourseVmFunding(vm);
      if (action) await queueCourseVmEnforcement(vm, action);
      await meterCourseVm(await read());
    },
    /** the provider confirms the stop */
    stopped: async () => {
      await getPool().query(
        "UPDATE compute_vms SET state='stopped',stopped_at=clock_timestamp() WHERE id=$1 AND desired_state='stopped'",
        [id],
      );
      expect((await read()).state).toBe("stopped");
    },
  };
}

/** A course volume in service. */
export async function volumeFixture(c?: Awaited<ReturnType<typeof course>>) {
  c ??= await course();
  const id = randomUUID();
  await getPool().query(
    `INSERT INTO compute_volumes (id,name,owner_account_id,owning_bay_id,provider,region,role,funding_mode,
      size_gb,desired_size_gb,effective_size_gb,state,desired_state,attachment_state,attachment_generation,created_at,metadata)
    VALUES ($1,'kept-volume',$2,$3,'nebius','region','home','account-prepaid',1,1,1,'ready','ready','detached',0,NOW(),$4)`,
    [
      id,
      c.student,
      getConfiguredBayId(),
      {
        billing: {
          rate: stoppedRate,
          course_funding: {
            source: c.source,
            funding_epoch: randomUUID(),
            retention_agreement: { version: 2 },
          },
        },
      },
    ],
  );
  const read = async () => (await getComputeVolumeById(id))!;
  await requireCourseVolumeService(
    await reserveCourseVolume(await read()),
    true,
  );
  await getPool().query(
    "UPDATE compute_volumes SET ready_at=clock_timestamp() WHERE id=$1",
    [id],
  );
  return {
    ...c,
    id,
    kind: "volume",
    read,
    sweep: async () => {
      await enqueueCourseVolumeDeadlines();
      await enforceCourseVolumeFunding(await read());
    },
  };
}

export const resourceWork = async (id: string): Promise<string[]> =>
  (
    await getPool().query(
      "SELECT action FROM compute_resource_work WHERE resource_id=$1 ORDER BY created_at",
      [id],
    )
  ).rows.map((row) => row.action);

/** Runs for a while, then funding ends (no renewal in time). */
export async function endOfFunding(f: Awaited<ReturnType<typeof vmFixture>>) {
  await elapse([f.payer, f.student], 30);
  await f.sweep();
  expect(await resourceWork(f.id)).toEqual(["stop"]);
  await f.stopped();
  await f.sweep();
}
