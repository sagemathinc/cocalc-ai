/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Seed-local storage for release records. Like release approvals, every function
runs only on the seed; ./index.ts authorizes callers first.

- A release stores its full resolved plan; the hub computes the plan's
  SHA-256 and the approval binding from what it stored. Nothing updates the
  plan columns: a changed plan is a new release.
- approveReleaseLocal checks that the approver saw the stored plan (plan
  hash), then creates the release approval and records the "approved" event
  in one transaction.
- Events are numbered per release under a row lock on the release. Run events
  move the status: approved -> running -> completed | stopped.
*/

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import type {
  ReleaseApproval,
  ReleaseFreshAuthEvidence,
} from "@cocalc/conat/hub/api/release-approvals";
import {
  APPENDABLE_RELEASE_EVENT_KINDS,
  RELEASE_REVIEW_VERDICTS,
  type ReleaseEvent,
  type ReleaseEventKind,
  type ReleaseRecord,
  type ReleaseStatus,
} from "@cocalc/conat/hub/api/releases";
import {
  normalizeReleaseApprovalBinding,
  releaseApprovalBindingSha256,
  type ReleaseApprovalBinding,
} from "@cocalc/util/release-approval-binding";
import { releasePlanSha256 } from "@cocalc/util/release-plan";
import { isValidUUID } from "@cocalc/util/misc";
import {
  assertReleaseApprovalAuthority,
  createReleaseApprovalWithDb,
} from "@cocalc/server/release-approvals/store";

const MAX_TITLE_LENGTH = 200;
const MAX_DETAIL_BYTES = 16 * 1024;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

export class ReleaseStateError extends Error {
  code = "release_state";
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !isValidUUID(value)) {
    throw Error(`${label} must be a UUID`);
  }
  return value.toLowerCase();
}

function releaseNumber(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2 ** 31 - 1) {
    throw Error("release number must be a positive integer");
  }
  return n;
}

function title(value: unknown): string {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s || s.length > MAX_TITLE_LENGTH) {
    throw Error(`a title of 1 to ${MAX_TITLE_LENGTH} characters is required`);
  }
  return s;
}

function detailObject(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw Error("event detail must be a JSON object");
  }
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > MAX_DETAIL_BYTES) {
    throw Error(`event detail must be at most ${MAX_DETAIL_BYTES} bytes`);
  }
  return JSON.parse(text);
}

type Row = {
  number: number;
  title: string;
  site: string;
  action: string;
  plan?: Record<string, unknown>;
  plan_sha256: string;
  commits: Record<string, string>;
  digests: Record<string, string>;
  binding_sha256: string;
  status: ReleaseStatus;
  supersedes: number | null;
  approval_id: string | null;
  created_by: string;
  created: Date;
};

const COLUMNS = `number,title,site,action,plan_sha256,commits,digests,binding_sha256,
  status,supersedes,approval_id,created_by,created`;

function toRecord(row: Row): ReleaseRecord {
  return {
    number: Number(row.number),
    title: row.title,
    site: row.site,
    action: row.action,
    plan_sha256: row.plan_sha256,
    commits: row.commits,
    digests: row.digests,
    binding_sha256: row.binding_sha256,
    status: row.status,
    supersedes: row.supersedes == null ? null : Number(row.supersedes),
    approval_id: row.approval_id,
    created_by: row.created_by,
    created: new Date(row.created).toISOString(),
  };
}

// The approval binding of a stored release: what an approval must bind.
export function releaseBinding(row: {
  site: string;
  action: string;
  plan_sha256: string;
  commits: Record<string, string>;
  digests: Record<string, string>;
}): ReleaseApprovalBinding {
  return normalizeReleaseApprovalBinding({
    site: row.site,
    action: row.action,
    plan_sha256: row.plan_sha256,
    commits: row.commits,
    digests: row.digests,
  });
}

type Query = Pick<PoolClient, "query">;

async function transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
  assertReleaseApprovalAuthority();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function appendEventWithDb(
  db: Query,
  {
    number,
    kind,
    actor_account_id,
    detail,
  }: {
    number: number;
    kind: ReleaseEventKind;
    actor_account_id: string;
    detail: Record<string, unknown> | null;
  },
): Promise<ReleaseEvent> {
  // The caller holds the release row lock, so seq numbers cannot collide.
  const { rows } = await db.query(
    `INSERT INTO release_events(id,release_number,seq,kind,actor_account_id,detail)
     SELECT $1,$2,COALESCE(MAX(seq),0)+1,$3,$4,$5 FROM release_events WHERE release_number=$2
     RETURNING seq,kind,actor_account_id,detail,created`,
    [randomUUID(), number, kind, actor_account_id, detail],
  );
  const e = rows[0];
  return { ...e, created: new Date(e.created).toISOString() };
}

// The stored plan document must hash to the stored plan_sha256: what the
// page shows and the runner runs is the stored document, so the hash is
// checked against it, not only against what a caller once sent.
function assertStoredPlan(row: Row): void {
  if (row.plan == null || releasePlanSha256(row.plan) !== row.plan_sha256) {
    throw Object.assign(
      Error(`release ${row.number}'s stored plan does not match its hash`),
      { code: "release_plan_integrity" },
    );
  }
}

async function lockRelease(db: Query, number: number): Promise<Row> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS},plan FROM release_records WHERE number=$1 FOR UPDATE`,
    [number],
  );
  if (rows.length === 0) throw Error(`release ${number} not found`);
  return rows[0];
}

export async function createReleaseLocal({
  account_id,
  title: titleInput,
  site,
  action,
  plan,
  commits,
  digests,
  supersedes,
}: {
  account_id: string;
  title: unknown;
  site: unknown;
  action: unknown;
  plan: unknown;
  commits: unknown;
  digests: unknown;
  supersedes?: unknown;
}): Promise<ReleaseRecord> {
  const actor = uuid(account_id, "account_id");
  const name = title(titleInput);
  const plan_sha256 = releasePlanSha256(plan);
  const binding = normalizeReleaseApprovalBinding({
    site,
    action,
    plan_sha256,
    commits,
    digests,
  });
  const binding_sha256 = releaseApprovalBindingSha256(binding);
  const previous = supersedes == null ? null : releaseNumber(supersedes);
  return await transaction(async (db) => {
    // Serialize number allocation.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "release_records:number",
    ]);
    if (previous != null) {
      const { rows } = await db.query(
        "SELECT 1 FROM release_records WHERE number=$1",
        [previous],
      );
      if (rows.length === 0) throw Error(`release ${previous} not found`);
    }
    const { rows } = await db.query<Row>(
      `INSERT INTO release_records(number,title,site,action,plan,plan_sha256,commits,digests,binding_sha256,status,supersedes,created_by)
       SELECT COALESCE(MAX(number),0)+1,$1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10 FROM release_records
       RETURNING ${COLUMNS},plan`,
      [
        name,
        binding.site,
        binding.action,
        plan,
        plan_sha256,
        binding.commits,
        binding.digests,
        binding_sha256,
        previous,
        actor,
      ],
    );
    // The plan is shown and run from what was stored: refuse a plan whose
    // stored form does not hash to the same value (rolls back the insert).
    assertStoredPlan(rows[0]);
    const record = toRecord(rows[0]);
    await appendEventWithDb(db, {
      number: record.number,
      kind: "created",
      actor_account_id: actor,
      detail: { plan_sha256, binding_sha256, supersedes: previous },
    });
    return record;
  });
}

export async function getReleaseLocal({ number }: { number: unknown }) {
  assertReleaseApprovalAuthority();
  const n = releaseNumber(number);
  const pool = getPool();
  const { rows } = await pool.query<Row>(
    `SELECT ${COLUMNS},plan FROM release_records WHERE number=$1`,
    [n],
  );
  if (rows.length === 0) throw Error(`release ${n} not found`);
  const { rows: events } = await pool.query(
    `SELECT seq,kind,actor_account_id,detail,created FROM release_events
      WHERE release_number=$1 ORDER BY seq`,
    [n],
  );
  return {
    release: toRecord(rows[0]),
    plan: rows[0].plan as Record<string, unknown>,
    events: events.map((e) => ({
      ...e,
      created: new Date(e.created).toISOString(),
    })) as ReleaseEvent[],
  };
}

export async function listReleasesLocal({
  limit,
}: { limit?: unknown } = {}): Promise<ReleaseRecord[]> {
  assertReleaseApprovalAuthority();
  const n = limit == null ? DEFAULT_LIST_LIMIT : Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) {
    throw Error(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
  }
  const { rows } = await getPool().query<Row>(
    `SELECT ${COLUMNS} FROM release_records ORDER BY number DESC LIMIT $1`,
    [n],
  );
  return rows.map(toRecord);
}

export async function approveReleaseLocal({
  account_id,
  number,
  plan_sha256,
  consumer_account_id,
  reason,
  expires_in_seconds,
  fresh_auth,
}: {
  account_id: string;
  number: unknown;
  plan_sha256: unknown;
  consumer_account_id: unknown;
  reason: unknown;
  expires_in_seconds?: unknown;
  fresh_auth: ReleaseFreshAuthEvidence;
}): Promise<{ release: ReleaseRecord; approval: ReleaseApproval }> {
  const actor = uuid(account_id, "account_id");
  const n = releaseNumber(number);
  const shown = `${plan_sha256 ?? ""}`.trim().toLowerCase();
  return await transaction(async (db) => {
    const row = await lockRelease(db, n);
    if (row.status !== "draft") {
      throw new ReleaseStateError(
        `release ${n} is ${row.status}; only a draft can be approved`,
      );
    }
    assertStoredPlan(row);
    if (shown !== row.plan_sha256) {
      throw Object.assign(
        Error(
          `release ${n}'s plan is ${row.plan_sha256}, not the ${shown || "(none)"} you were shown`,
        ),
        { code: "release_plan_mismatch" },
      );
    }
    const approval = await createReleaseApprovalWithDb(db, {
      account_id: actor,
      binding: releaseBinding(row),
      reason,
      expires_in_seconds,
      consumer_account_id,
      fresh_auth,
    });
    if (approval.binding_sha256 !== row.binding_sha256) {
      throw Error("release binding changed; refusing to approve");
    }
    const { rows } = await db.query<Row>(
      `UPDATE release_records SET status='approved', approval_id=$2
        WHERE number=$1 AND status='draft' RETURNING ${COLUMNS}`,
      [n, approval.approval_id],
    );
    await appendEventWithDb(db, {
      number: n,
      kind: "approved",
      actor_account_id: actor,
      detail: {
        approval_id: approval.approval_id,
        plan_sha256: row.plan_sha256,
        binding_sha256: row.binding_sha256,
        consumer_account_id: approval.consumer_account_id,
        expires: approval.expires,
        fresh_auth,
      },
    });
    return { release: toRecord(rows[0]), approval };
  });
}

const NEXT_STATUS: Partial<Record<ReleaseEventKind, ReleaseStatus>> = {
  run_started: "running",
  run_completed: "completed",
  run_stopped: "stopped",
};

// Which statuses each appendable event kind is allowed in.
const ALLOWED_IN: Record<string, ReleaseStatus[]> = {
  run_started: ["approved"],
  step_started: ["running"],
  step_finished: ["running"],
  run_completed: ["running"],
  run_stopped: ["running", "approved"],
  verified: ["running", "completed", "stopped"],
  review_verdict: ["draft", "approved", "running", "completed", "stopped"],
  note: ["draft", "approved", "running", "completed", "stopped"],
};

// Kinds any admin may append; they are timeline entries only.
const OPEN_KINDS = new Set<ReleaseEventKind>(["note", "review_verdict"]);

function optionalText(value: unknown, label: string, max: number) {
  if (value == null) return undefined;
  if (typeof value !== "string" || value.trim().length > max) {
    throw Error(`${label} must be a string of at most ${max} characters`);
  }
  return value.trim() || undefined;
}

// A review verdict's detail has a fixed shape, so the timeline can be read
// as an audit trail.
function reviewVerdictDetail(
  detail: Record<string, unknown> | null,
): Record<string, unknown> {
  if (detail == null) throw Error("a review verdict needs a detail object");
  for (const key of Object.keys(detail)) {
    if (!["verdict", "reviewer", "ref", "note"].includes(key)) {
      throw Error(`unknown review verdict field: ${key}`);
    }
  }
  if (!RELEASE_REVIEW_VERDICTS.includes(detail.verdict as any)) {
    throw Error(`verdict must be one of ${RELEASE_REVIEW_VERDICTS.join(", ")}`);
  }
  const out: Record<string, unknown> = { verdict: detail.verdict };
  const reviewer = optionalText(detail.reviewer, "reviewer", 100);
  const ref = optionalText(detail.ref, "ref", 200);
  const note = optionalText(detail.note, "note", 4000);
  if (reviewer) out.reviewer = reviewer;
  if (ref) out.ref = ref;
  if (note) out.note = note;
  return out;
}

export async function appendReleaseEventLocal({
  account_id,
  number,
  kind,
  detail,
}: {
  account_id: string;
  number: unknown;
  kind: unknown;
  detail?: unknown;
}): Promise<ReleaseEvent> {
  const actor = uuid(account_id, "account_id");
  const n = releaseNumber(number);
  if (!APPENDABLE_RELEASE_EVENT_KINDS.includes(kind as ReleaseEventKind)) {
    throw Error(
      `kind must be one of ${APPENDABLE_RELEASE_EVENT_KINDS.join(", ")}`,
    );
  }
  const k = kind as ReleaseEventKind;
  let body = detailObject(detail);
  if (k === "review_verdict") body = reviewVerdictDetail(body);
  return await transaction(async (db) => {
    const row = await lockRelease(db, n);
    if (!ALLOWED_IN[k].includes(row.status)) {
      throw new ReleaseStateError(
        `cannot record ${k} on release ${n}, which is ${row.status}`,
      );
    }
    if (!OPEN_KINDS.has(k)) {
      // Run events come only from the runner: the approval's consumer, after
      // it consumed the approval.
      const { rows } = await db.query(
        "SELECT consumer_account_id,consumed_at,consumed_by FROM release_approvals WHERE approval_id=$1",
        [row.approval_id],
      );
      const approval = rows[0];
      if (approval == null || approval.consumer_account_id !== actor) {
        throw new ReleaseStateError(
          `only the approval's consumer account may record ${k} on release ${n}`,
        );
      }
      if (k === "run_started" && approval.consumed_at == null) {
        throw new ReleaseStateError(
          `release ${n}'s approval must be consumed before the run starts`,
        );
      }
    }
    const event = await appendEventWithDb(db, {
      number: n,
      kind: k,
      actor_account_id: actor,
      detail: body,
    });
    const next = NEXT_STATUS[k];
    if (next != null) {
      await db.query("UPDATE release_records SET status=$2 WHERE number=$1", [
        n,
        next,
      ]);
    }
    return event;
  });
}
