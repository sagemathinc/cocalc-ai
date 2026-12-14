/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Seed-local storage for release approvals. Every function here runs only on the
seed bay, which is the one site-wide authority for approvals; callers on other
bays reach it through the inter-bay service. Authorization (admin, fresh auth)
is checked by the caller in ./index.ts before these functions run.

Each change and its audit event are written in one transaction. A consume is a
single conditional UPDATE, so under any concurrency at most one consume of an
approval succeeds.
*/

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import type {
  ReleaseApproval,
  ReleaseApprovalEvent,
  ReleaseApprovalRejection,
  ReleaseApprovalState,
  ReleaseFreshAuthEvidence,
} from "@cocalc/conat/hub/api/release-approvals";
import {
  normalizeReleaseApprovalBinding,
  releaseApprovalBindingSha256,
} from "@cocalc/util/release-approval-binding";
import { isValidUUID } from "@cocalc/util/misc";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";

export const DEFAULT_EXPIRES_IN_SECONDS = 4 * 60 * 60;
export const MIN_EXPIRES_IN_SECONDS = 60;
export const MAX_EXPIRES_IN_SECONDS = 24 * 60 * 60;
const MAX_REASON_LENGTH = 2000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;
const STATES: ReleaseApprovalState[] = [
  "active",
  "consumed",
  "revoked",
  "expired",
];

export function assertReleaseApprovalAuthority(): void {
  if (getConfiguredBayId() !== getConfiguredClusterSeedBayId()) {
    throw Error("Release approvals are authoritative on the seed bay");
  }
}

export class ReleaseApprovalRejectedError extends Error {
  code = "release_approval_rejected";
  constructor(public rejection: ReleaseApprovalRejection) {
    super(`release approval rejected: ${rejection}`);
  }
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !isValidUUID(value)) {
    throw Error(`${label} must be a UUID`);
  }
  return value.toLowerCase();
}

function reasonText(value: unknown): string {
  const reason = typeof value === "string" ? value.trim() : "";
  if (!reason || reason.length > MAX_REASON_LENGTH) {
    throw Error(`a reason of 1 to ${MAX_REASON_LENGTH} characters is required`);
  }
  return reason;
}

function expiresIn(value: unknown): number {
  if (value == null) return DEFAULT_EXPIRES_IN_SECONDS;
  const n = Number(value);
  if (
    !Number.isInteger(n) ||
    n < MIN_EXPIRES_IN_SECONDS ||
    n > MAX_EXPIRES_IN_SECONDS
  ) {
    throw Error(
      `expires_in_seconds must be an integer from ${MIN_EXPIRES_IN_SECONDS} to ${MAX_EXPIRES_IN_SECONDS}`,
    );
  }
  return n;
}

type Row = {
  approval_id: string;
  binding: any;
  binding_sha256: string;
  reason: string;
  created_by: string;
  consumer_account_id: string;
  created: Date;
  expires: Date;
  consumed_at: Date | null;
  consumed_by: string | null;
  revoked_at: Date | null;
  revoked_by: string | null;
  revoke_reason: string | null;
  now: Date;
};

const COLUMNS = `approval_id,binding,binding_sha256,reason,created_by,consumer_account_id,
  created,expires,consumed_at,consumed_by,revoked_at,revoked_by,revoke_reason,NOW() AS now`;

function iso(d: Date | null): string | null {
  return d == null ? null : new Date(d).toISOString();
}

function stateOf(row: Row): ReleaseApprovalState {
  if (row.consumed_at != null) return "consumed";
  if (row.revoked_at != null) return "revoked";
  if (new Date(row.expires) <= new Date(row.now)) return "expired";
  return "active";
}

function toApproval(row: Row): ReleaseApproval {
  return {
    approval_id: row.approval_id,
    binding: normalizeReleaseApprovalBinding(row.binding),
    binding_sha256: row.binding_sha256,
    state: stateOf(row),
    reason: row.reason,
    created_by: row.created_by,
    created: iso(row.created)!,
    expires: iso(row.expires)!,
    consumer_account_id: row.consumer_account_id,
    consumed_at: iso(row.consumed_at),
    consumed_by: row.consumed_by,
    revoked_at: iso(row.revoked_at),
    revoked_by: row.revoked_by,
    revoke_reason: row.revoke_reason,
  };
}

type Query = Pick<PoolClient, "query">;

async function recordEvent(
  db: Query,
  {
    approval_id,
    event,
    actor_account_id,
    detail,
  }: {
    approval_id: string;
    event: ReleaseApprovalEvent["event"];
    actor_account_id: string;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO release_approval_events(id,approval_id,event,actor_account_id,detail)
     VALUES($1,$2,$3,$4,$5)`,
    [randomUUID(), approval_id, event, actor_account_id, detail ?? null],
  );
}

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

type CreateApprovalOpts = {
  account_id: string;
  binding: unknown;
  reason: unknown;
  expires_in_seconds?: unknown;
  consumer_account_id: unknown;
  // Fresh-auth evidence of the creating admin, for the audit event.
  fresh_auth?: ReleaseFreshAuthEvidence;
};

export async function createReleaseApprovalLocal(
  opts: CreateApprovalOpts,
): Promise<ReleaseApproval> {
  return await transaction((db) => createReleaseApprovalWithDb(db, opts));
}

// Create an approval inside the caller's transaction (a release record and
// its approval commit together). The caller must be on the seed.
export async function createReleaseApprovalWithDb(
  db: Query,
  {
    account_id,
    binding: input,
    reason,
    expires_in_seconds,
    consumer_account_id,
    fresh_auth,
  }: CreateApprovalOpts,
): Promise<ReleaseApproval> {
  assertReleaseApprovalAuthority();
  const actor = uuid(account_id, "account_id");
  const binding = normalizeReleaseApprovalBinding(input);
  const binding_sha256 = releaseApprovalBindingSha256(binding);
  const why = reasonText(reason);
  const seconds = expiresIn(expires_in_seconds);
  // Required: an approval that any admin could consume could be used up by
  // someone other than the intended runner before it runs.
  const consumer = uuid(consumer_account_id, "consumer_account_id");
  const approval_id = randomUUID();
  {
    const { rows } = await db.query<Row>(
      `INSERT INTO release_approvals(approval_id,binding,binding_sha256,reason,created_by,consumer_account_id,expires)
       VALUES($1,$2,$3,$4,$5,$6,NOW() + make_interval(secs => $7))
       RETURNING ${COLUMNS}`,
      [approval_id, binding, binding_sha256, why, actor, consumer, seconds],
    );
    await recordEvent(db, {
      approval_id,
      event: "created",
      actor_account_id: actor,
      detail: {
        binding_sha256,
        expires_in_seconds: seconds,
        consumer_account_id: consumer,
        fresh_auth: fresh_auth ?? null,
      },
    });
    return toApproval(rows[0]);
  }
}

export async function consumeReleaseApprovalLocal({
  account_id,
  approval_id,
  binding: input,
}: {
  account_id: string;
  approval_id: unknown;
  binding: unknown;
}): Promise<ReleaseApproval> {
  const actor = uuid(account_id, "account_id");
  const id = uuid(approval_id, "approval_id");
  const binding_sha256 = releaseApprovalBindingSha256(input);
  const consumed = await transaction(async (db) => {
    // The one statement that can mark an approval used: all conditions are
    // checked by the database under the row lock, so concurrent consumes of
    // the same approval cannot both succeed.
    const { rows } = await db.query<Row>(
      `UPDATE release_approvals SET consumed_at=NOW(), consumed_by=$2
        WHERE approval_id=$1 AND binding_sha256=$3
          AND consumed_at IS NULL AND revoked_at IS NULL AND expires > NOW()
          AND consumer_account_id=$2
        RETURNING ${COLUMNS}`,
      [id, actor, binding_sha256],
    );
    if (rows.length === 0) return null;
    await recordEvent(db, {
      approval_id: id,
      event: "consumed",
      actor_account_id: actor,
      detail: { binding_sha256 },
    });
    return toApproval(rows[0]);
  });
  if (consumed != null) return consumed;

  // Refused: find out why and audit it. Nothing here can mark the approval
  // used, so the classification may race harmlessly with other calls.
  const rejection = await transaction(async (db) => {
    const { rows } = await db.query<Row>(
      `SELECT ${COLUMNS} FROM release_approvals WHERE approval_id=$1`,
      [id],
    );
    const row = rows[0];
    const rejection: ReleaseApprovalRejection =
      row == null
        ? "not_found"
        : row.consumed_at != null
          ? "consumed"
          : row.revoked_at != null
            ? "revoked"
            : new Date(row.expires) <= new Date(row.now)
              ? "expired"
              : row.binding_sha256 !== binding_sha256
                ? "binding_mismatch"
                : row.consumer_account_id !== actor
                  ? "consumer_mismatch"
                  : // the approval became usable again: impossible, since
                    // nothing clears consumed/revoked; refuse anyway
                    "consumed";
    if (row != null) {
      await recordEvent(db, {
        approval_id: id,
        event: "consume_rejected",
        actor_account_id: actor,
        detail: { rejection, binding_sha256 },
      });
    }
    return rejection;
  });
  throw new ReleaseApprovalRejectedError(rejection);
}

export async function revokeReleaseApprovalLocal({
  account_id,
  approval_id,
  reason,
  fresh_auth,
}: {
  account_id: string;
  approval_id: unknown;
  reason: unknown;
  fresh_auth?: ReleaseFreshAuthEvidence;
}): Promise<ReleaseApproval> {
  const actor = uuid(account_id, "account_id");
  const id = uuid(approval_id, "approval_id");
  const why = reasonText(reason);
  return await transaction(async (db) => {
    const { rows } = await db.query<Row>(
      `UPDATE release_approvals SET revoked_at=NOW(), revoked_by=$2, revoke_reason=$3
        WHERE approval_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL
        RETURNING ${COLUMNS}`,
      [id, actor, why],
    );
    if (rows.length === 0) {
      const { rows: existing } = await db.query<Row>(
        `SELECT ${COLUMNS} FROM release_approvals WHERE approval_id=$1`,
        [id],
      );
      if (existing.length === 0) throw Error("release approval not found");
      throw Error(
        `release approval is already ${stateOf(existing[0])}; nothing to revoke`,
      );
    }
    await recordEvent(db, {
      approval_id: id,
      event: "revoked",
      actor_account_id: actor,
      detail: { reason: why, fresh_auth: fresh_auth ?? null },
    });
    return toApproval(rows[0]);
  });
}

export async function getReleaseApprovalLocal({
  approval_id,
}: {
  approval_id: unknown;
}): Promise<{ approval: ReleaseApproval; events: ReleaseApprovalEvent[] }> {
  assertReleaseApprovalAuthority();
  const id = uuid(approval_id, "approval_id");
  const pool = getPool();
  const { rows } = await pool.query<Row>(
    `SELECT ${COLUMNS} FROM release_approvals WHERE approval_id=$1`,
    [id],
  );
  if (rows.length === 0) throw Error("release approval not found");
  const { rows: events } = await pool.query(
    `SELECT id,approval_id,event,actor_account_id,detail,created
       FROM release_approval_events WHERE approval_id=$1 ORDER BY created, id`,
    [id],
  );
  return {
    approval: toApproval(rows[0]),
    events: events.map((e) => ({ ...e, created: iso(e.created)! })),
  };
}

export async function listReleaseApprovalsLocal({
  state,
  limit,
}: {
  state?: unknown;
  limit?: unknown;
} = {}): Promise<ReleaseApproval[]> {
  assertReleaseApprovalAuthority();
  if (state != null && !STATES.includes(state as ReleaseApprovalState)) {
    throw Error(`state must be one of ${STATES.join(", ")}`);
  }
  const n = limit == null ? DEFAULT_LIST_LIMIT : Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) {
    throw Error(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
  }
  const where =
    state === "consumed"
      ? "consumed_at IS NOT NULL"
      : state === "revoked"
        ? "consumed_at IS NULL AND revoked_at IS NOT NULL"
        : state === "expired"
          ? "consumed_at IS NULL AND revoked_at IS NULL AND expires <= NOW()"
          : state === "active"
            ? "consumed_at IS NULL AND revoked_at IS NULL AND expires > NOW()"
            : "TRUE";
  const { rows } = await getPool().query<Row>(
    `SELECT ${COLUMNS} FROM release_approvals WHERE ${where}
      ORDER BY created DESC, approval_id LIMIT $1`,
    [n],
  );
  return rows.map(toApproval);
}
