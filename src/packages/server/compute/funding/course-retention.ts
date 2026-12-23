/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// After the hold for a course's stopped disk ends, the site pays for it
// (retained-course-storage). Once the course can't pay for it, this is limited:
// the disk is kept for a number of days, the student and the instructor are told
// three times, and then it is deleted the way its owner would delete it.
//
// Each such period is one row in compute_course_retentions, and everything here
// follows from that row and the resource. What can't be read (the resource, the
// course's funding at the payer's bay) throws, and then nothing starts, advances
// or is deleted.
//
// A row's period never starts again. An admin's decision, another instructor or
// turning the feature on again ends the row and makes a new one, with all
// notices. So nothing that was sent or decided for an older period can count for a
// newer one. A row has the id of the turning on that it began under, and it is over
// if the setting has another one or none: nobody has to see that it was off. Only
// the sweep changes a row, except for the columns in which an admin records a
// decision.

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { v5 as uuidv5 } from "uuid";
import { getLogger } from "@cocalc/backend/logger";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import type { CourseVmFundingSource } from "@cocalc/util/compute-vm-funding";
import { course_retention_switch } from "@cocalc/util/db-schema/site-defaults";
import { moneyToDbString, toDecimal } from "@cocalc/util/money";
import { getCourseRetentionSettings } from "../config";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { acceptedCourseRetention } from "./course-disk";
import { withFundingResourceMeterLock } from "./resource-meter-lock";
import { sendComputeResourceNotice } from "./resource-notices";
import {
  listRetainedCourseStorage,
  noneBeforeSchemaUpdate,
  reserveEnds,
  storageRate,
  surelyExists,
} from "./retained-course-storage";
import { courseVmBinding, payerApi } from "./vm-funding";
import { recoverExistingCourseVmFunding } from "./vm-worker-recovery";
import { courseVolumeBinding } from "./volume-funding";
import { recoverCourseVolumeFunding } from "./volume-recovery";

const logger = getLogger("compute:funding:course-retention");

type Kind = "vm" | "volume";
const TABLES = { vm: "compute_vms", volume: "compute_volumes" } as const;

const DAY_MS = 24 * 60 * 60_000;
// Sent in this order. At least so many days pass after it is delivered.
const NOTICES = [
  { name: "start", days: 0 },
  { name: "week", days: 7 },
  { name: "day", days: 1 },
] as const;
// (all notices fit)
const MIN_DAYS = 7;
const GIVE_UP_NOTICE_MS = 3 * DAY_MS;
// The course's credit was asked for at most so long before a disk is deleted.
const MAX_CREDIT_AGE_MS = 5000;

/** What an admin has to decide about: its owner didn't accept this rule, it isn't
 * known which instructor to tell, or a notice can't be delivered. */
type Hold = "terms" | "instructor" | "undelivered";

interface Retention {
  id: string;
  resource_kind: Kind;
  resource_id: string;
  funding_epoch: string;
  owner_account_id: string;
  /** null if it isn't known: then it is held */
  payer_account_id: string | null;
  days: number;
  delete_at: Date;
  notices: {
    [name in (typeof NOTICES)[number]["name"]]?: {
      /** the same for every attempt, so that it is stored once */
      id: string;
      sent_at: string;
      delivered_at?: string;
    };
  };
  state: "active" | "held";
  hold: Hold | null;
  reason: string | null;
  /** an admin decided to go on, with a new full period */
  decided_at: Date | null;
  /** the turning on of the setting that it began under */
  switched_on: string | null;
  now: Date;
}

type Resource = (ComputeVmRow | ComputeVolumeRow) & {
  /** it runs, or is attached to a VM that does */
  in_use: boolean;
  /** its owner is switching it to personal funding, it isn't known if it is
   * attached, or the VM that it is attached to has to be deleted first */
  busy: boolean;
};

type Db = Pick<PoolClient, "query">;

const RUNS = (vm: string) =>
  `(${vm}.desired_state='running' OR ${vm}.stopped_at IS NULL)`;
// (a volume is switched in one step, a VM isn't)
const SWITCHING = (vm: string) =>
  `(EXISTS (SELECT 1 FROM compute_vm_personal_consents c WHERE c.vm_id=${vm} AND c.state='preparing')
    OR EXISTS (SELECT 1 FROM compute_resource_work w WHERE w.resource_id=${vm}
      AND w.action='personal_funding_handoff' AND w.payload->'result' IS NULL))`;

const RESOURCE = {
  vm: `SELECT r.*,${RUNS("r")} AS in_use,${SWITCHING("r.id")} AS busy
    FROM compute_vms r`,
  volume: `SELECT r.*,(vm.id IS NOT NULL AND ${RUNS("vm")}) AS in_use,
      (r.attachment_state='unknown' OR ${SWITCHING("vm.id")} OR vm.desired_state='deleted' OR EXISTS (
        SELECT 1 FROM compute_course_retentions o WHERE o.resource_id=vm.id AND o.state IN ('active','held'))
      ) IS TRUE AS busy
    FROM compute_volumes r LEFT JOIN compute_vms vm ON vm.id=r.attached_vm_id AND vm.deleted_at IS NULL`,
};

async function readResource(
  db: Db,
  kind: Kind,
  id: string,
): Promise<Resource | undefined> {
  return (await db.query(`${RESOURCE[kind]} WHERE r.id=$1`, [id])).rows[0];
}

/** With the VM that a volume is attached to: it can't start meanwhile either. */
async function lockResource(db: Db, kind: Kind, id: string) {
  await db.query(`SELECT 1 FROM ${TABLES[kind]} WHERE id=$1 FOR UPDATE`, [id]);
  if (kind === "volume")
    await db.query(
      `SELECT 1 FROM compute_vms WHERE id=(SELECT attached_vm_id FROM compute_volumes WHERE id=$1) FOR SHARE`,
      [id],
    );
  return await readResource(db, kind, id);
}

async function readOpen(
  db: Db,
  resource_id: string,
  lock = false,
): Promise<Retention | undefined> {
  const { rows } = await db.query(
    `SELECT *,clock_timestamp() AS now FROM compute_course_retentions
     WHERE resource_id=$1 AND state IN ('active','held')${lock ? " FOR UPDATE" : ""}`,
    [resource_id],
  );
  return rows[0];
}

const epochOf = ({ id, metadata }: Resource): string =>
  metadata.billing.course_funding.funding_epoch ?? id;

/** Why the site doesn't keep it for this course funding (anymore), if so. */
function endReason(
  resource: Resource | undefined,
  epoch: string,
): string | undefined {
  if (!resource || resource.deleted_at || resource.desired_state === "deleted")
    return "resource-deleted";
  const funding = resource.metadata.billing.course_funding;
  if ((funding?.binding ?? funding)?.source?.kind !== "course")
    return "other-funding";
  if (epochOf(resource) !== epoch) return "restarted";
  if (resource.in_use) return "in-use";
  // A growth has its own hold, and a lost reservation can be found while its hold
  // is still open.
  if (funding.binding && Date.now() < Math.max(...reserveEnds(funding)))
    return "course-funded";
}

/** Whom the course's credit is asked from, and what for: only storage that the
 * provider confirmed. */
function charge(kind: Kind, resource: Resource) {
  const { hourly_cost_usd, confirmed } = storageRate(kind, resource);
  return {
    binding: resource.metadata.billing.course_funding.binding,
    hourly_cost_usd: toDecimal(hourly_cost_usd).mul(confirmed).toString(),
  };
}

/** Does the credit that the course has left cover this disk for `days`, together
 * with the others that this bay keeps? Otherwise the same credit would count for
 * each of them. So the answer is the same for all disks of a grant. */
async function courseCanPay(
  kind: Kind,
  resource: Resource,
  days: number,
): Promise<boolean> {
  // (nothing can be charged to a course without a reservation)
  if (!resource.metadata.billing.course_funding.binding) return false;
  const binding =
    kind === "vm"
      ? courseVmBinding(resource as ComputeVmRow)
      : courseVolumeBinding(resource as ComputeVolumeRow);
  const { pool_id, grant_id } = binding.source as CourseVmFundingSource;
  let pool = toDecimal(0);
  let grant = toDecimal(0);
  for (const other of ["vm", "volume"] as const) {
    const { rows } = await getPool().query<Resource>(
      `${RESOURCE[other]} WHERE r.owning_bay_id=$1 AND r.deleted_at IS NULL
         AND r.metadata#>>'{billing,course_funding,binding,source,pool_id}'=$2`,
      [getConfiguredBayId(), pool_id],
    );
    for (const r of rows) {
      if (!surelyExists(other, r) || endReason(r, epochOf(r))) continue;
      const cost = toDecimal(charge(other, r).hourly_cost_usd).mul(24 * days);
      pool = pool.plus(cost);
      if (
        r.metadata.billing.course_funding.binding.source.grant_id === grant_id
      )
        grant = grant.plus(cost);
    }
  }
  const { payer_account_id: account_id } = binding;
  const { storage_covered } = await (
    await payerApi(account_id)
  ).getComputeVmFallbackDecision({
    account_id,
    binding,
    storage_usd: { pool: moneyToDbString(pool), grant: moneyToDbString(grant) },
  });
  if (typeof storage_covered !== "boolean")
    throw new Error("the payer's bay can't tell if the course can pay");
  return storage_covered;
}

/** Undefined if it isn't known, neither from its funding nor from an admin. */
async function findInstructor({
  id,
  metadata,
}: Resource): Promise<string | undefined> {
  const { binding, source } = metadata.billing.course_funding;
  return (
    (binding ?? source).payer_account_id ??
    (
      await getPool().query(
        `SELECT COALESCE((SELECT payer_account_id FROM compute_funding_pools WHERE id=$1),
           (SELECT payer_account_id FROM compute_course_retentions WHERE resource_id=$2 ORDER BY started_at DESC LIMIT 1)) AS id`,
        [source.pool_id, id],
      )
    ).rows[0].id ??
    undefined
  );
}

/** Its owner accepted this rule when they made it, or an admin decided about that
 * once: then the owner got the notices of that period. */
async function knowsTerms({ id, metadata }: Resource): Promise<boolean> {
  return (
    acceptedCourseRetention(metadata.billing.course_funding) ||
    (
      await getPool().query(
        "SELECT 1 FROM compute_course_retentions WHERE resource_id=$1 AND hold='terms' AND reason='decided'",
        [id],
      )
    ).rows.length > 0
  );
}

/** A full period, except if the last one was only interrupted, because the course
 * could pay or the volume was used in between: then the days that were left then
 * are left now. Not if the feature was off since that one began. */
async function start(
  kind: Kind,
  resource: Resource,
  instructor: string | undefined,
  days: number,
  switched_on: string,
) {
  const [hold, why]: [Hold | null, string | null] = !(await knowsTerms(
    resource,
  ))
    ? [
        "terms",
        "its owner didn't accept that it is deleted some time after its course can't pay for it",
      ]
    : !instructor
      ? ["instructor", "its instructor isn't known"]
      : [null, null];
  await getPool().query(
    `INSERT INTO compute_course_retentions
       (id,owning_bay_id,resource_kind,resource_id,funding_epoch,owner_account_id,payer_account_id,days,started_at,delete_at,notices,state,hold,reason,switched_on)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8::integer,clock_timestamp(),clock_timestamp()+GREATEST(make_interval(days=>$9::integer),
         COALESCE((SELECT CASE WHEN hold IS NULL AND switched_on=$13::uuid AND reason IN ('course-funded','in-use') THEN delete_at-ended_at END
            FROM compute_course_retentions WHERE resource_id=$4 AND funding_epoch=$5
            ORDER BY started_at DESC LIMIT 1),make_interval(days=>$8::integer))),'{}',$10,$11,$12,$13::uuid`,
    [
      randomUUID(),
      resource.owning_bay_id,
      kind,
      resource.id,
      epochOf(resource),
      resource.owner_account_id,
      instructor,
      days,
      MIN_DAYS,
      hold ? "held" : "active",
      hold,
      why,
      switched_on,
    ],
  );
}

async function sendDueNotice(retention: Retention, resource: Resource) {
  const { id, delete_at, now } = retention;
  const notice = NOTICES.find(
    ({ name }) => !retention.notices[name]?.delivered_at,
  );
  if (
    !notice ||
    (notice.days && delete_at.valueOf() - now.valueOf() > notice.days * DAY_MS)
  )
    return;
  // First store what is sent: a late notice moves the date that it tells.
  const {
    rows: [sending],
  } = await getPool().query<Retention>(
    `UPDATE compute_course_retentions SET delete_at=GREATEST(delete_at,clock_timestamp()+make_interval(days=>$2::integer)),
       notices=jsonb_set(notices,ARRAY[$3::text],COALESCE(notices->$3::text,jsonb_build_object('id',$4::text,'sent_at',clock_timestamp())))
     WHERE id=$1 AND state='active' RETURNING *`,
    [id, notice.days, notice.name, randomUUID()],
  );
  if (!sending) return;
  const { id: notice_id, sent_at } = sending.notices[notice.name]!;
  // (only if this notice of this period is still the one that is being sent)
  const record = async (change: string, params: unknown[]) =>
    await getPool().query(
      `UPDATE compute_course_retentions SET ${change}
       WHERE id=$1 AND state='active' AND notices#>>ARRAY[$2::text,'id']=$3`,
      [id, notice.name, notice_id, ...params],
    );
  const { owner_account_id: student, payer_account_id: instructor } = sending;
  try {
    for (const [account_id, recipient] of [
      [student, "student"],
      ...(instructor === student ? [] : [[instructor, "instructor"]]),
    ] as [string, "student" | "instructor"][])
      await sendComputeResourceNotice({
        id: uuidv5(recipient, notice_id),
        account_id,
        recipient,
        resource_id: resource.id,
        resource_kind: sending.resource_kind,
        resource_name: resource.name.slice(0, 200),
        action: "delete",
        phase: "scheduled",
        delete_at: sending.delete_at.toISOString(),
        no_reservation: !resource.metadata.billing.course_funding.binding,
        observed_at: now.toISOString(),
      });
  } catch (err) {
    logger.warn("course retention notice not delivered", {
      id,
      notice: notice.name,
      err,
    });
    if (now.valueOf() - Date.parse(sent_at) >= GIVE_UP_NOTICE_MS)
      await record("state='held',hold='undelivered',reason=$4", [
        `the "${notice.name}" notice can't be delivered since ${sent_at}: ${err}`,
      ]);
    return;
  }
  await record(
    "notices=jsonb_set(notices,ARRAY[$2::text,'delivered_at'],to_jsonb(clock_timestamp()))",
    [],
  );
}

const isDue = ({ state, decided_at, notices, delete_at, now }: Retention) =>
  state === "active" &&
  !decided_at &&
  now >= delete_at &&
  NOTICES.every(
    ({ name, days }) =>
      now.valueOf() - Date.parse(notices[name]?.delivered_at ?? "") >=
      days * DAY_MS,
  );

const SWITCH = "compute_vm_course_retention_enabled";
/** Which time the feature was turned on; undefined if it is off. Not the cached
 * setting: this bay's own, as it is now, and with `lock` until the transaction ends. */
async function switchedOn(db: Db, lock = false): Promise<string | undefined> {
  const { rows } = await db.query(
    `SELECT value FROM server_settings WHERE name=$1${lock ? " FOR SHARE" : ""}`,
    [SWITCH],
  );
  return course_retention_switch(rows[0]?.value);
}

/** Is the period still valid at the seed, where admins save the setting? This bay's
 * copy can be old. Throws if the seed doesn't answer: then nothing is deleted. */
async function seedAgrees({ switched_on }: Retention): Promise<boolean> {
  const seed = getConfiguredClusterSeedBayId();
  // (its own setting is checked in the transaction)
  if (seed === getConfiguredBayId()) return true;
  const { settings } = await getInterBayBridge()
    .bayOps(seed, { timeout_ms: MAX_CREDIT_AGE_MS })
    .getSiteSettings({
      names: [SWITCH],
      source_bay_id: getConfiguredBayId(),
    });
  return course_retention_switch(settings[0]?.value) === switched_on;
}

/** What an owner's deletion does, all in one transaction. `asked` is what the
 * course couldn't pay for, and `asked_at` when that was asked. If that is too long
 * ago once everything is locked, or once everything is written (each write can wait
 * too), nothing is deleted, and the next sweep asks again. */
async function deleteIfDue(
  kind: Kind,
  id: string,
  asked: ReturnType<typeof charge>,
  asked_at: number,
) {
  const client = await getPool().connect();
  const rolledBackAsTooOld = async () => {
    const age_ms = performance.now() - asked_at;
    if (age_ms <= MAX_CREDIT_AGE_MS) return false;
    await client.query("ROLLBACK");
    logger.warn(
      "course disk not deleted: its credit was asked for too long ago",
      { kind, id, age_ms },
    );
    return true;
  };
  try {
    await client.query("BEGIN");
    const retention = await readOpen(client, id, true);
    const resource = await lockResource(client, kind, id);
    if (
      !retention ||
      !isDue(retention) ||
      endReason(resource, retention.funding_epoch) ||
      resource!.busy ||
      !isDeepStrictEqual(charge(kind, resource!), asked) ||
      (await switchedOn(client, true)) !== retention.switched_on
    ) {
      await client.query("ROLLBACK");
      return;
    }
    if (await rolledBackAsTooOld()) return;
    await client.query(
      `UPDATE ${TABLES[kind]} SET desired_state='deleted',state='deleting',error=NULL,updated_at=NOW() WHERE id=$1`,
      [id],
    );
    const key = `retention-expired:${retention.id}`;
    await client.query(
      `INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,project_id,actor_kind,action,idempotency_key,old_state,new_state,status,details,created_at)
       VALUES ($1,$2,$3,$4,$5,'system','delete',$6,$7,'deleting','requested',$8,NOW())`,
      [
        randomUUID(),
        kind,
        id,
        resource!.owner_account_id,
        resource!.project_id ?? null,
        key,
        resource!.state,
        { reason: "retention-expired", retention_id: retention.id },
      ],
    );
    const action = kind === "vm" ? "delete" : "delete_volume";
    await client.query(
      `INSERT INTO compute_resource_work (id,resource_kind,resource_id,action,idempotency_key,payload,state,attempt,created_at,updated_at)
       SELECT $1,$2,$3,$4,$5,'{}','queued',0,NOW(),NOW() WHERE NOT EXISTS (
         SELECT 1 FROM compute_resource_work WHERE resource_id=$3 AND action=$4 AND state IN ('queued','in_progress'))`,
      [randomUUID(), kind, id, action, key],
    );
    await client.query(
      "UPDATE compute_course_retentions SET state='deleted',ended_at=clock_timestamp(),reason='retention-expired' WHERE id=$1",
      [retention.id],
    );
    if (await rolledBackAsTooOld()) return;
    await client.query("COMMIT");
    logger.info("deleting a course's disk that it can't pay for", {
      kind,
      id,
      retention,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function end(retention: Retention, reason: string) {
  await getPool().query(
    `UPDATE compute_course_retentions SET state='ended',ended_at=clock_timestamp(),reason=$2
     WHERE id=$1 AND state IN ('active','held')`,
    [retention.id, reason],
  );
  logger.info("the period of a course's disk ended", { reason, retention });
}

async function sweepResource(
  kind: Kind,
  id: string,
  funding_epoch: string | undefined,
) {
  const switched_on = await switchedOn(getPool());
  if (!switched_on) return;
  const { days } = await getCourseRetentionSettings();
  let retention = await readOpen(getPool(), id);
  const epoch = retention?.funding_epoch ?? funding_epoch;
  if (!epoch) return;
  let resource = await readResource(getPool(), kind, id);
  let ended = endReason(resource, epoch);
  const funding = resource?.metadata.billing.course_funding;
  if (!ended && !funding.binding && funding.funding_epoch) {
    // Only the payer's bay knows if there is a reservation whose answer was lost.
    await (kind === "vm"
      ? recoverExistingCourseVmFunding(resource as ComputeVmRow)
      : recoverCourseVolumeFunding(resource as ComputeVolumeRow));
    resource = await readResource(getPool(), kind, id);
    ended = endReason(resource, epoch);
  }
  if (!ended && (resource as ComputeVolumeRow).attachment_state === "unknown")
    throw new Error("it isn't known if the volume is in use");
  const asked_at = performance.now();
  if (!ended && (await courseCanPay(kind, resource!, retention?.days ?? days)))
    ended = "course-funded";
  if (ended) {
    if (retention) await end(retention, ended);
    return;
  }
  // only what surely exists
  if (!surelyExists(kind, resource)) return;
  const instructor = await findInstructor(resource!);
  const again = retention?.decided_at
    ? "decided"
    : retention?.state === "active" && retention.switched_on !== switched_on
      ? "turned-off"
      : retention && (retention.payer_account_id ?? undefined) !== instructor
        ? "instructor-found"
        : undefined;
  if (again) await end(retention!, again);
  if (!retention || again) {
    await start(kind, resource!, instructor, days, switched_on);
    retention = (await readOpen(getPool(), id))!;
  }
  // (these two do nothing for a held one)
  await sendDueNotice(retention, resource!);
  retention = await readOpen(getPool(), id);
  if (!retention || !isDue(retention)) return;
  if (!(await seedAgrees(retention))) {
    logger.warn("course disk not deleted: the seed has another setting", {
      kind,
      id,
    });
    return;
  }
  await deleteIfDue(kind, id, charge(kind, resource!), asked_at);
}

/** Each resource under its meter lock, so that no other worker, settlement or
 * switch to personal funding changes it meanwhile. The payer can be on another
 * bay, so the course's credit is read a few seconds before the deletion, not in its
 * transaction.
 *
 * Only one sweep at a time, and what is due first goes first: each deletion can make
 * the course's credit enough for the disks after it. */
export async function sweepCourseRetentions(): Promise<void> {
  await withSessionAdvisoryLock({
    lockKey: `compute-course-retentions:${getConfiguredBayId()}`,
    fn: sweepAll,
  });
}

async function sweepAll(): Promise<void> {
  if (!(await switchedOn(getPool()))) return;
  const found = new Map<string, { kind: Kind; funding_epoch?: string }>();
  const { rows } = await getPool().query(
    `SELECT resource_id,resource_kind FROM compute_course_retentions
     WHERE owning_bay_id=$1 AND state IN ('active','held') ORDER BY delete_at,resource_id`,
    [getConfiguredBayId()],
  );
  for (const { resource_id, resource_kind } of rows)
    found.set(resource_id, { kind: resource_kind });
  for (const { kind, id, funding_epoch } of await listRetainedCourseStorage())
    if (funding_epoch)
      found.set(id, { kind: kind === "VM" ? "vm" : "volume", funding_epoch });
  for (const [id, { kind, funding_epoch }] of found) {
    try {
      await withFundingResourceMeterLock(
        kind,
        id,
        () => sweepResource(kind, id, funding_epoch),
        { retryContention: true },
      );
    } catch (err) {
      logger.warn("course retention unchanged, will try again", {
        kind,
        id,
        err,
      });
    }
  }
}

/** Show until when CoCalc keeps the ones that their course can't pay for. */
export async function addRetentionDates(
  resources: {
    id: string;
    funding_status?: {
      source: { kind: string };
      funding_version?: string;
      storage_funded_until?: string;
      retained_until?: string;
    };
  }[],
): Promise<void> {
  const ended = resources.filter(
    ({ funding_status: s }) =>
      s?.source.kind === "course" &&
      !(Date.parse(s.storage_funded_until ?? "") > Date.now()),
  );
  if (!ended.length) return;
  const { switched_on } = await getCourseRetentionSettings();
  if (!switched_on) return;
  const { rows } = await getPool()
    .query(
      `SELECT resource_id,funding_epoch,delete_at FROM compute_course_retentions
     WHERE resource_id=ANY($1::uuid[]) AND state='active' AND switched_on=$2`,
      [ended.map(({ id }) => id), switched_on],
    )
    .catch(noneBeforeSchemaUpdate);
  for (const { id, funding_status } of ended) {
    const row = rows.find((r) => r.resource_id === id);
    if (row && row.funding_epoch === (funding_status!.funding_version ?? id))
      funding_status!.retained_until = row.delete_at.toISOString();
  }
}
