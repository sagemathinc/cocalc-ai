/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// After the hold for a course's stopped disk ends, the site pays for it
// (retained-course-storage). Once the course can't pay for it, this is limited:
// the disk is kept for a number of days, the student and the instructor are told
// three times, and then it is deleted the way its owner would delete it.
//
// Each such time is one row in compute_course_retentions, and everything here
// follows from that row and the resource. What can't be read (the resource, the
// course's funding at the payer's bay) throws, and then nothing starts, advances
// or is deleted.

import { randomUUID } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import { getLogger } from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { COURSE_VOLUME_RETENTION_AGREEMENT } from "@cocalc/util/compute-volume-funding";
import { moneyToDbString, toDecimal } from "@cocalc/util/money";
import { getCourseRetentionSettings } from "../config";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { withFundingResourceMeterLock } from "./resource-meter-lock";
import { sendComputeResourceNotice } from "./resource-notices";
import {
  listRetainedCourseStorage,
  reserveEnds,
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
// Sent in this order. After it is delivered, at least so many days remain.
const NOTICES = [
  { name: "start", days: 0 },
  { name: "week", days: 7 },
  { name: "day", days: 1 },
] as const;
// (all notices fit)
const MIN_DAYS = 7;
const GIVE_UP_NOTICE_MS = 3 * DAY_MS;

interface Retention {
  id: string;
  resource_kind: Kind;
  resource_id: string;
  funding_epoch: string;
  owner_account_id: string;
  /** null if it was never found out */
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
  reason: string | null;
  actor_account_id: string | null;
  now: Date;
}

type Resource = (ComputeVmRow | ComputeVolumeRow) & {
  /** it runs, or is attached to a VM that does */
  in_use: boolean;
  /** its owner is switching it to personal funding, or the VM that it is
   * attached to has to be deleted first */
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

async function readResource(
  db: Db,
  kind: Kind,
  id: string,
  lock = false,
): Promise<Resource | undefined> {
  const { rows } = await db.query(
    (kind === "vm"
      ? `SELECT r.*,${RUNS("r")} AS in_use,${SWITCHING("r.id")} AS busy
         FROM compute_vms r WHERE r.id=$1`
      : `SELECT r.*,(vm.id IS NOT NULL AND ${RUNS("vm")}) AS in_use,
           (${SWITCHING("vm.id")} OR vm.desired_state='deleted' OR EXISTS (
             SELECT 1 FROM compute_course_retentions o WHERE o.resource_id=vm.id AND o.state IN ('active','held'))
           ) IS TRUE AS busy
         FROM compute_volumes r LEFT JOIN compute_vms vm ON vm.id=r.attached_vm_id AND vm.deleted_at IS NULL
         WHERE r.id=$1`) + (lock ? " FOR UPDATE OF r" : ""),
    [id],
  );
  return rows[0];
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
  if ((funding.funding_epoch ?? resource.id) !== epoch) return "restarted";
  if (resource.in_use) return "in-use";
  // A growth has its own hold, and a lost reservation can be found while its hold
  // is still open.
  if (funding.binding && Date.now() < Math.max(...reserveEnds(funding)))
    return "course-funded";
}

/** Does the credit that the course has left cover this disk for `days`? */
async function courseCanPay(
  kind: Kind,
  resource: Resource,
  days: number,
): Promise<boolean> {
  const { billing } = resource.metadata;
  // (nothing can be charged to a course without a reservation)
  if (!billing.course_funding.binding) return false;
  const [binding, rate] =
    kind === "vm"
      ? [courseVmBinding(resource as ComputeVmRow), billing.stopped_rate]
      : [courseVolumeBinding(resource as ComputeVolumeRow), billing.rate];
  const { payer_account_id: account_id } = binding;
  const { storage_covered } = await (
    await payerApi(account_id)
  ).getComputeVmFallbackDecision({
    account_id,
    binding,
    storage_usd: moneyToDbString(
      toDecimal(rate.hourly_cost_usd).mul(24 * days),
    ),
  });
  if (typeof storage_covered !== "boolean")
    throw new Error("the payer's bay can't tell if the course can pay");
  return storage_covered;
}

/** A course that could pay in between, without paying for a new hold, only
 * stopped the clock: the days that were left then are left now.
 *
 * Someone who creates a course volume accepts how long it is kept. If the
 * version that they accepted didn't say it, the row starts as held. So does one
 * without a known instructor, who can't be told. */
async function start(kind: Kind, resource: Resource, days: number) {
  const { binding, source, retention_agreement, funding_epoch } =
    resource.metadata.billing.course_funding;
  const payer =
    (binding ?? source).payer_account_id ??
    (
      await getPool().query(
        "SELECT payer_account_id FROM compute_funding_pools WHERE id=$1",
        [source.pool_id],
      )
    ).rows[0]?.payer_account_id;
  const undecided =
    kind === "volume" &&
    !(retention_agreement?.version >= COURSE_VOLUME_RETENTION_AGREEMENT)
      ? `its owner accepted version ${retention_agreement?.version ?? "(none)"} of the retention agreement, which doesn't say when it is deleted`
      : !payer
        ? "its instructor isn't known"
        : null;
  await getPool().query(
    `INSERT INTO compute_course_retentions
       (id,owning_bay_id,resource_kind,resource_id,funding_epoch,owner_account_id,payer_account_id,days,started_at,delete_at,notices,state,reason)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8::integer,clock_timestamp(),clock_timestamp()+GREATEST(make_interval(days=>$9::integer),
         COALESCE((SELECT delete_at-ended_at FROM compute_course_retentions WHERE resource_id=$4 AND funding_epoch=$5
            ORDER BY started_at DESC LIMIT 1),make_interval(days=>$8::integer))),'{}',$10,$11`,
    [
      randomUUID(),
      resource.owning_bay_id,
      kind,
      resource.id,
      funding_epoch ?? resource.id,
      resource.owner_account_id,
      payer,
      days,
      MIN_DAYS,
      undecided ? "held" : "active",
      undecided,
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
  const { owner_account_id: student, payer_account_id: instructor } = sending;
  try {
    for (const [account_id, recipient] of [
      [student, "student"],
      ...(!instructor || instructor === student
        ? []
        : [[instructor, "instructor"]]),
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
      await getPool().query(
        "UPDATE compute_course_retentions SET state='held',reason=$2 WHERE id=$1 AND state='active'",
        [
          id,
          `the "${notice.name}" notice can't be delivered since ${sent_at}: ${err}`,
        ],
      );
    return;
  }
  await getPool().query(
    `UPDATE compute_course_retentions SET notices=jsonb_set(notices,ARRAY[$2::text,'delivered_at'],to_jsonb(clock_timestamp()))
     WHERE id=$1 AND state='active'`,
    [id, notice.name],
  );
}

const deletionDecided = ({ reason, actor_account_id }: Retention) =>
  reason === "admin-delete" && actor_account_id != null;

function isDue(retention: Retention): boolean {
  const { state, notices, delete_at, now } = retention;
  if (state !== "active") return false;
  if (deletionDecided(retention)) return true;
  // the last of the three
  const told = Date.parse(notices.day?.delivered_at ?? "");
  return now.valueOf() - told >= DAY_MS && now >= delete_at;
}

/** What an owner's deletion does, all in one transaction. */
async function deleteIfDue(kind: Kind, id: string) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const retention = await readOpen(client, id, true);
    const resource = await readResource(client, kind, id, true);
    if (
      !retention ||
      !isDue(retention) ||
      endReason(resource, retention.funding_epoch) ||
      resource!.busy
    ) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(
      `UPDATE ${TABLES[kind]} SET desired_state='deleted',state='deleting',error=NULL,updated_at=NOW() WHERE id=$1`,
      [id],
    );
    const key = `retention-expired:${retention.id}`;
    const actor = deletionDecided(retention)
      ? retention.actor_account_id
      : null;
    await client.query(
      `INSERT INTO compute_resource_events (id,resource_kind,resource_id,owner_account_id,project_id,actor_account_id,actor_kind,action,idempotency_key,old_state,new_state,status,details,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'delete',$8,$9,'deleting','requested',$10,NOW())`,
      [
        randomUUID(),
        kind,
        id,
        resource!.owner_account_id,
        resource!.project_id ?? null,
        actor,
        actor ? "human" : "system",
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

async function sweepResource(
  kind: Kind,
  id: string,
  funding_epoch: string | undefined,
  days: number,
) {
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
  if (!ended && (await courseCanPay(kind, resource!, retention?.days ?? days)))
    ended = "course-funded";
  if (ended) {
    if (retention) {
      await getPool().query(
        `UPDATE compute_course_retentions SET state='ended',ended_at=clock_timestamp(),reason=$2,actor_account_id=NULL
         WHERE id=$1 AND state IN ('active','held')`,
        [retention.id, ended],
      );
      logger.info("a course's disk isn't to be deleted anymore", {
        ended,
        retention,
      });
    }
    return;
  }
  if (!retention) {
    // only what surely exists
    if (!surelyExists(kind === "vm" ? "VM" : "Volume", resource)) return;
    await start(kind, resource!, days);
    retention = (await readOpen(getPool(), id))!;
  }
  // (these two do nothing for a held one)
  if (!deletionDecided(retention)) await sendDueNotice(retention, resource!);
  await deleteIfDue(kind, id);
}

/** Each resource under its meter lock, so that no other worker, settlement or
 * switch to personal funding changes it meanwhile. The payer can be on another
 * bay, so the course's credit is read right before the deletion's transaction,
 * not in it. */
export async function sweepCourseRetentions(): Promise<void> {
  const { days } = await getCourseRetentionSettings();
  const found = new Map<string, { kind: Kind; funding_epoch?: string }>();
  const { rows } = await getPool().query(
    `SELECT resource_id,resource_kind FROM compute_course_retentions
     WHERE owning_bay_id=$1 AND state IN ('active','held')`,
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
        () => sweepResource(kind, id, funding_epoch, days),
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
  const { rows } = await getPool()
    .query(
      `SELECT resource_id,funding_epoch,delete_at FROM compute_course_retentions
     WHERE resource_id=ANY($1::uuid[]) AND state='active'`,
      [ended.map(({ id }) => id)],
    )
    .catch((err) => {
      // The table doesn't exist yet: a hub can start before the schema update.
      if (err?.code === "42P01") return { rows: [] };
      throw err;
    });
  for (const { id, funding_status } of ended) {
    const row = rows.find((r) => r.resource_id === id);
    if (row && row.funding_epoch === (funding_status!.funding_version ?? id))
      funding_status!.retained_until = row.delete_at.toISOString();
  }
}
