/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool, { type PoolClient } from "@cocalc/database/pool";
import { totalmem } from "node:os";
import centralLog from "@cocalc/database/postgres/central-log";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import getLogger from "@cocalc/backend/logger";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { getClusterAccountsByIds } from "@cocalc/server/inter-bay/accounts";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { getEffectiveMembershipUsageLimits } from "@cocalc/server/membership/effective-limits";
import { resolveMembershipForAccount } from "@cocalc/server/membership/resolve";
import {
  encodeRuntimeSponsorDenial,
  type RuntimeSponsorDenial,
} from "@cocalc/util/runtime-sponsor-denial";

type Queryable = Pick<PoolClient, "query">;
const logger = getLogger("projects:runtime-slots");

export type ProjectRuntimeSlotState =
  | "starting"
  | "running"
  | "released"
  | "expired"
  | "failed";

export interface ProjectRuntimeSlot {
  sponsor_account_id: string;
  project_id: string;
  owning_bay_id: string;
  host_id?: string | null;
  state: ProjectRuntimeSlotState;
  actor_account_id?: string | null;
  reason?: string | null;
  acquired_at: Date | string;
  heartbeat_at: Date | string;
  expires_at: Date | string;
  op_id?: string | null;
  metadata?: Record<string, unknown> | null;
}

export type RuntimeSponsorSlotDenial = RuntimeSponsorDenial;

export class RuntimeSponsorSlotsExhaustedError extends Error {
  public readonly denial: RuntimeSponsorSlotDenial;

  constructor(denial: RuntimeSponsorSlotDenial) {
    super(encodeRuntimeSponsorDenial(denial));
    this.name = "RuntimeSponsorSlotsExhaustedError";
    this.denial = denial;
  }
}

export interface ReserveProjectRuntimeSlotOptions {
  sponsor_account_id: string;
  project_id: string;
  owning_bay_id: string;
  host_id?: string | null;
  actor_account_id?: string | null;
  reason?: string | null;
  op_id?: string | null;
  state?: Extract<ProjectRuntimeSlotState, "starting" | "running">;
  ttl_ms?: number;
  metadata?: Record<string, unknown>;
  client?: PoolClient;
}

export interface ReserveProjectRuntimeSlotResult {
  sponsor_account_id: string;
  project_id: string;
  limit?: number;
  current: number;
  existing: boolean;
  slot: ProjectRuntimeSlot;
}

export interface CheckProjectRuntimeSlotOptions {
  sponsor_account_id: string;
  project_id: string;
  client?: PoolClient;
}

export interface ProjectRuntimeSlotHeartbeatInput {
  sponsor_account_id: string;
  project_id: string;
  owning_bay_id?: string;
  host_id?: string | null;
  state?: Extract<ProjectRuntimeSlotState, "starting" | "running">;
  ttl_ms?: number;
  metadata?: Record<string, unknown>;
}

const ACTIVE_SLOT_STATES = ["starting", "running"] as const;
const DEFAULT_RUNTIME_SLOT_TTL_MS = 15 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const HEARTBEAT_TTL_MS = 30 * 60 * 1000;
const RUNTIME_SLOT_ADMISSION_LOCK_PREFIX = "project-runtime-slot-admission:";
const STAR_GLOBAL_RUNTIME_SLOT_ADMISSION_LOCK_KEY = `${RUNTIME_SLOT_ADMISSION_LOCK_PREFIX}star-global`;
const STAR_DEFAULT_MAX_RUNNING_PROJECTS = 100;
const STAR_MIN_DERIVED_MAX_RUNNING_PROJECTS = 5;
const STAR_RUNNING_PROJECTS_PER_RAM_GB = 2;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

function logRuntimeSlotEvent(
  event: string,
  value: Record<string, unknown>,
): void {
  centralLog({ event, value }).catch((err) => {
    logger.warn("failed to write runtime slot central log event", {
      event,
      err: `${err}`,
    });
  });
}

function normalizePositiveInteger(value: unknown): number | undefined {
  const n =
    typeof value === "string" && value.trim()
      ? Number(value.trim())
      : typeof value === "number"
        ? value
        : NaN;
  if (!Number.isFinite(n) || n <= 0) {
    return undefined;
  }
  return Math.floor(n);
}

function isStarSetupProfile(): boolean {
  return `${process.env.COCALC_SETUP_PROFILE ?? ""}`.trim() === "star";
}

function getStarGlobalRunningProjectLimit(): number | undefined {
  if (!isStarSetupProfile()) {
    return undefined;
  }
  const configured = normalizePositiveInteger(
    process.env.COCALC_STAR_MAX_RUNNING_PROJECTS,
  );
  if (configured != null) {
    return configured;
  }
  const totalRamGb = totalmem() / 1024 ** 3;
  return Math.min(
    STAR_DEFAULT_MAX_RUNNING_PROJECTS,
    Math.max(
      STAR_MIN_DERIVED_MAX_RUNNING_PROJECTS,
      Math.floor(totalRamGb * STAR_RUNNING_PROJECTS_PER_RAM_GB),
    ),
  );
}

function expirationDate(ttl_ms: number | undefined): Date {
  return new Date(Date.now() + (ttl_ms ?? DEFAULT_RUNTIME_SLOT_TTL_MS));
}

async function lockRuntimeSponsorSlotAdmission(
  client: Queryable,
  sponsor_account_id: string,
): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `${RUNTIME_SLOT_ADMISSION_LOCK_PREFIX}${sponsor_account_id}`,
  ]);
}

async function lockStarGlobalRuntimeSlotAdmissionIfNeeded(
  client: Queryable,
): Promise<void> {
  if (getStarGlobalRunningProjectLimit() == null) {
    return;
  }
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    STAR_GLOBAL_RUNTIME_SLOT_ADMISSION_LOCK_KEY,
  ]);
}

async function expireStaleRuntimeSlots(client: Queryable): Promise<void> {
  const { rows } = await client.query<{
    sponsor_account_id: string;
    project_id: string;
    owning_bay_id: string;
    host_id?: string | null;
    state: string;
  }>(
    `
      UPDATE project_runtime_slots
         SET state='expired',
             metadata=COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('expired_by', 'runtime-slot-admission')
       WHERE state = ANY($1)
         AND expires_at < NOW()
       RETURNING sponsor_account_id, project_id, owning_bay_id, host_id, state
    `,
    [ACTIVE_SLOT_STATES],
  );
  if (rows.length === 0) return;
  logRuntimeSlotEvent("project_runtime_slot_expired", {
    count: rows.length,
    sample: rows.slice(0, 20),
  });
}

async function assertStarGlobalRunningProjectCapacity(
  client: Queryable,
  project_id: string,
): Promise<void> {
  const limit = getStarGlobalRunningProjectLimit();
  if (limit == null) {
    return;
  }
  const { rows } = await client.query<{
    count: number | string;
    includes_project: boolean | null;
  }>(
    `
      SELECT COUNT(DISTINCT project_id)::INT AS count,
             COALESCE(BOOL_OR(project_id=$2), false) AS includes_project
        FROM project_runtime_slots
       WHERE state = ANY($1)
    `,
    [ACTIVE_SLOT_STATES, project_id],
  );
  const current = Number(rows[0]?.count ?? 0);
  const includesProject = rows[0]?.includes_project === true;
  if (includesProject || current < limit) {
    return;
  }
  logRuntimeSlotEvent("star_global_runtime_slot_denied", {
    project_id,
    limit,
    current,
  });
  throw new Error(
    `CoCalc Star is already running ${current}/${limit} projects. Stop a running project or raise the Star running-project cap before starting another project.`,
  );
}

async function assertRuntimeSponsorNotBanned(
  client: Queryable,
  sponsor_account_id: string,
): Promise<void> {
  const { rows } = await client.query<{ banned: boolean | null }>(
    "SELECT banned FROM accounts WHERE account_id=$1",
    [sponsor_account_id],
  );
  if (rows[0]?.banned === true) {
    throw new Error("runtime sponsor account is banned");
  }
  if (!rows[0]) {
    throw new Error("runtime sponsor account not found");
  }
}

async function loadActiveSlotsForSponsor(
  client: Queryable,
  sponsor_account_id: string,
): Promise<ProjectRuntimeSlot[]> {
  const { rows } = await client.query<ProjectRuntimeSlot>(
    `
      SELECT sponsor_account_id, project_id, owning_bay_id, host_id, state,
             actor_account_id, reason, acquired_at, heartbeat_at, expires_at,
             op_id, metadata
        FROM project_runtime_slots
       WHERE sponsor_account_id=$1
         AND state = ANY($2)
       ORDER BY heartbeat_at DESC, acquired_at DESC
    `,
    [sponsor_account_id, ACTIVE_SLOT_STATES],
  );
  return rows;
}

function runtimeSponsorSlotDenialFromActiveSlots({
  sponsor_account_id,
  project_id,
  activeSlots,
  limit,
}: {
  sponsor_account_id: string;
  project_id: string;
  activeSlots: ProjectRuntimeSlot[];
  limit?: number;
}): RuntimeSponsorSlotDenial | undefined {
  if (limit == null) return undefined;
  if (activeSlots.some((slot) => slot.project_id === project_id)) {
    return undefined;
  }
  if (activeSlots.length < limit) return undefined;
  return {
    code: "runtime_sponsor_slots_exhausted",
    sponsor_account_id,
    limit,
    current: activeSlots.length,
    active_projects: activeSlots.map((slot) => ({
      project_id: slot.project_id,
      state: slot.state === "starting" ? "starting" : "running",
    })),
  };
}

export async function getProjectRuntimeSlotDenialLocal({
  sponsor_account_id,
  project_id,
  client,
}: CheckProjectRuntimeSlotOptions): Promise<
  RuntimeSponsorSlotDenial | undefined
> {
  const pool = client ?? getPool();
  await expireStaleRuntimeSlots(pool);
  await assertRuntimeSponsorNotBanned(pool, sponsor_account_id);
  await assertStarGlobalRunningProjectCapacity(pool, project_id);
  const activeSlots = await loadActiveSlotsForSponsor(pool, sponsor_account_id);
  const membership = await resolveMembershipForAccount(sponsor_account_id);
  const limit = normalizePositiveInteger(
    getEffectiveMembershipUsageLimits(membership)
      .max_sponsored_running_projects,
  );
  return runtimeSponsorSlotDenialFromActiveSlots({
    sponsor_account_id,
    project_id,
    activeSlots,
    limit,
  });
}

async function reserveProjectRuntimeSlotInTransaction(
  client: PoolClient,
  opts: ReserveProjectRuntimeSlotOptions,
): Promise<ReserveProjectRuntimeSlotResult> {
  await lockStarGlobalRuntimeSlotAdmissionIfNeeded(client);
  await lockRuntimeSponsorSlotAdmission(client, opts.sponsor_account_id);
  await expireStaleRuntimeSlots(client);
  await assertRuntimeSponsorNotBanned(client, opts.sponsor_account_id);
  await assertStarGlobalRunningProjectCapacity(client, opts.project_id);
  const activeSlots = await loadActiveSlotsForSponsor(
    client,
    opts.sponsor_account_id,
  );
  const existingSlot = activeSlots.find(
    (slot) => slot.project_id === opts.project_id,
  );
  const current = existingSlot ? activeSlots.length : activeSlots.length + 1;
  const membership = await resolveMembershipForAccount(opts.sponsor_account_id);
  const limit = normalizePositiveInteger(
    getEffectiveMembershipUsageLimits(membership)
      .max_sponsored_running_projects,
  );

  if (!existingSlot && limit != null && activeSlots.length >= limit) {
    const denial = runtimeSponsorSlotDenialFromActiveSlots({
      sponsor_account_id: opts.sponsor_account_id,
      project_id: opts.project_id,
      activeSlots,
      limit,
    });
    if (denial) {
      logRuntimeSlotEvent("project_runtime_slot_denied", {
        sponsor_account_id: opts.sponsor_account_id,
        project_id: opts.project_id,
        owning_bay_id: opts.owning_bay_id,
        host_id: opts.host_id ?? null,
        actor_account_id: opts.actor_account_id ?? null,
        reason: opts.reason ?? null,
        limit,
        current: activeSlots.length,
      });
      throw new RuntimeSponsorSlotsExhaustedError(denial);
    }
  }

  const { rows } = await client.query<ProjectRuntimeSlot>(
    `
      INSERT INTO project_runtime_slots
        (sponsor_account_id, project_id, owning_bay_id, host_id, state,
         actor_account_id, reason, acquired_at, heartbeat_at, expires_at,
         op_id, metadata)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW(), $8, $9, $10)
      ON CONFLICT (sponsor_account_id, project_id)
      DO UPDATE SET
        owning_bay_id=EXCLUDED.owning_bay_id,
        host_id=EXCLUDED.host_id,
        state=EXCLUDED.state,
        actor_account_id=EXCLUDED.actor_account_id,
        reason=EXCLUDED.reason,
        heartbeat_at=NOW(),
        expires_at=EXCLUDED.expires_at,
        op_id=EXCLUDED.op_id,
        metadata=EXCLUDED.metadata
      RETURNING sponsor_account_id, project_id, owning_bay_id, host_id, state,
                actor_account_id, reason, acquired_at, heartbeat_at,
                expires_at, op_id, metadata
    `,
    [
      opts.sponsor_account_id,
      opts.project_id,
      opts.owning_bay_id,
      opts.host_id ?? null,
      opts.state ?? "starting",
      opts.actor_account_id ?? null,
      opts.reason ?? null,
      expirationDate(opts.ttl_ms),
      opts.op_id ?? null,
      opts.metadata ?? {},
    ],
  );
  return {
    sponsor_account_id: opts.sponsor_account_id,
    project_id: opts.project_id,
    limit,
    current,
    existing: !!existingSlot,
    slot: rows[0],
  };
}

export async function reserveProjectRuntimeSlotLocal(
  opts: ReserveProjectRuntimeSlotOptions,
): Promise<ReserveProjectRuntimeSlotResult> {
  const pool = opts.client ?? getPool();
  const client =
    "release" in pool ? (pool as PoolClient) : await getPool().connect();
  const release = "release" in pool ? undefined : () => client.release();
  try {
    await client.query("BEGIN");
    try {
      const result = await reserveProjectRuntimeSlotInTransaction(client, opts);
      await client.query("COMMIT");
      logRuntimeSlotEvent("project_runtime_slot_reserved", {
        sponsor_account_id: result.sponsor_account_id,
        project_id: result.project_id,
        owning_bay_id: result.slot.owning_bay_id,
        host_id: result.slot.host_id ?? null,
        actor_account_id: result.slot.actor_account_id ?? null,
        reason: result.slot.reason ?? null,
        state: result.slot.state,
        limit: result.limit ?? null,
        current: result.current,
        existing: result.existing,
      });
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    release?.();
  }
}

export async function heartbeatProjectRuntimeSlotLocal({
  sponsor_account_id,
  project_id,
  state = "running",
  host_id,
  ttl_ms,
  metadata,
  runtime_generation,
  client,
}: {
  sponsor_account_id: string;
  project_id: string;
  state?: Extract<ProjectRuntimeSlotState, "starting" | "running">;
  host_id?: string | null;
  ttl_ms?: number;
  metadata?: Record<string, unknown>;
  // Which run of the project the slot is for.  Without it the slot belongs to
  // no particular run, and only a stop or its expiry ends it.
  runtime_generation?: number;
  client?: PoolClient;
}): Promise<boolean> {
  const pool = client ?? getPool();
  const { rowCount } = await pool.query(
    `
      UPDATE project_runtime_slots
         SET state=$3,
             host_id=COALESCE($4, host_id),
             heartbeat_at=NOW(),
             expires_at=$5,
             metadata=(COALESCE($6::jsonb, metadata, '{}'::jsonb) - 'runtime_generation')
               || jsonb_strip_nulls(jsonb_build_object('runtime_generation', $8::bigint))
       WHERE sponsor_account_id=$1
         AND project_id=$2
         AND state = ANY($7)
         AND EXISTS (
           SELECT 1
             FROM accounts
            WHERE account_id=$1
              AND banned IS NOT TRUE
         )
    `,
    [
      sponsor_account_id,
      project_id,
      state,
      host_id ?? null,
      expirationDate(ttl_ms),
      metadata ?? null,
      ACTIVE_SLOT_STATES,
      state === "running" ? (runtime_generation ?? null) : null,
    ],
  );
  const released = (rowCount ?? 0) > 0;
  if (released) {
    logRuntimeSlotEvent("project_runtime_slot_released", {
      sponsor_account_id,
      project_id,
      state,
    });
  }
  return released;
}

export async function heartbeatProjectRuntimeSlotsBatchLocal({
  slots,
  ttl_ms,
  client,
}: {
  slots: ProjectRuntimeSlotHeartbeatInput[];
  ttl_ms?: number;
  client?: PoolClient;
}): Promise<{ heartbeated: number }> {
  if (slots.length === 0) {
    return { heartbeated: 0 };
  }
  const pool = client ?? getPool();
  const payload = slots.map((slot) => ({
    sponsor_account_id: slot.sponsor_account_id,
    project_id: slot.project_id,
    owning_bay_id: slot.owning_bay_id ?? getConfiguredBayId(),
    host_id: slot.host_id ?? null,
    state: slot.state === "starting" ? "starting" : "running",
    metadata: slot.metadata ?? {},
  }));
  const { rowCount } = await pool.query(
    `
      WITH input AS (
        SELECT *
          FROM jsonb_to_recordset($1::jsonb) AS x(
            sponsor_account_id uuid,
            project_id uuid,
            owning_bay_id text,
            host_id uuid,
            state text,
            metadata jsonb
          )
      )
      INSERT INTO project_runtime_slots
        (sponsor_account_id, project_id, owning_bay_id, host_id, state,
         acquired_at, heartbeat_at, expires_at, metadata)
      SELECT sponsor_account_id, project_id, owning_bay_id, host_id,
             CASE WHEN state='starting' THEN 'starting' ELSE 'running' END,
             NOW(), NOW(), $2, COALESCE(metadata, '{}'::jsonb)
        FROM input
        JOIN accounts ON accounts.account_id = input.sponsor_account_id
       WHERE accounts.banned IS NOT TRUE
      ON CONFLICT (sponsor_account_id, project_id)
      DO UPDATE SET
        owning_bay_id=EXCLUDED.owning_bay_id,
        host_id=EXCLUDED.host_id,
        state=EXCLUDED.state,
        heartbeat_at=NOW(),
        expires_at=EXCLUDED.expires_at,
        -- A slot that keeps running keeps the run it is for.  This never sets
        -- the run: what was read about the project can be older than the slot.
        metadata=(EXCLUDED.metadata - 'runtime_generation')
          || CASE
            WHEN project_runtime_slots.state='running' AND EXCLUDED.state='running'
              THEN jsonb_strip_nulls(jsonb_build_object(
                'runtime_generation',
                project_runtime_slots.metadata->'runtime_generation'
              ))
            ELSE '{}'::jsonb
          END
    `,
    [JSON.stringify(payload), expirationDate(ttl_ms)],
  );
  return { heartbeated: rowCount ?? 0 };
}

export async function releaseProjectRuntimeSlotLocal({
  sponsor_account_id,
  project_id,
  state = "released",
  client,
}: {
  sponsor_account_id: string;
  project_id: string;
  state?: Extract<ProjectRuntimeSlotState, "released" | "failed">;
  client?: PoolClient;
}): Promise<boolean> {
  const pool = client ?? getPool();
  const { rowCount } = await pool.query(
    `
      UPDATE project_runtime_slots
         SET state=$3,
             heartbeat_at=NOW(),
             expires_at=NOW()
       WHERE sponsor_account_id=$1
         AND project_id=$2
         AND state = ANY($4)
    `,
    [sponsor_account_id, project_id, state, ACTIVE_SLOT_STATES],
  );
  return (rowCount ?? 0) > 0;
}

// Release the slot of one run of the project, which ended by itself.  A slot
// that a later start has taken, or whose run isn't known, is left alone.
export async function releaseEndedProjectRuntimeSlotLocal({
  sponsor_account_id,
  project_id,
  runtime_generation,
  client,
}: {
  sponsor_account_id: string;
  project_id: string;
  runtime_generation: number;
  client?: PoolClient;
}): Promise<boolean> {
  const pool = client ?? getPool();
  const { rowCount } = await pool.query(
    `
      UPDATE project_runtime_slots
         SET state='released',
             heartbeat_at=NOW(),
             expires_at=NOW()
       WHERE sponsor_account_id=$1
         AND project_id=$2
         AND state='running'
         AND metadata->>'runtime_generation' = $3::text
    `,
    [sponsor_account_id, project_id, `${runtime_generation}`],
  );
  return (rowCount ?? 0) > 0;
}

export async function listProjectRuntimeSlotsLocal({
  sponsor_account_id,
  active_only = true,
  client,
}: {
  sponsor_account_id: string;
  active_only?: boolean;
  client?: PoolClient;
}): Promise<ProjectRuntimeSlot[]> {
  const pool = client ?? getPool();
  if (active_only) {
    await expireStaleRuntimeSlots(pool);
    return await loadActiveSlotsForSponsor(pool, sponsor_account_id);
  }
  const { rows } = await pool.query<ProjectRuntimeSlot>(
    `
      SELECT sponsor_account_id, project_id, owning_bay_id, host_id, state,
             actor_account_id, reason, acquired_at, heartbeat_at, expires_at,
             op_id, metadata
        FROM project_runtime_slots
       WHERE sponsor_account_id=$1
       ORDER BY heartbeat_at DESC, acquired_at DESC
    `,
    [sponsor_account_id],
  );
  return rows;
}

async function runtimeSponsorHomeBay(
  sponsor_account_id: string,
): Promise<string> {
  const location = await resolveAccountHomeBay({
    account_id: sponsor_account_id,
    user_account_id: sponsor_account_id,
  });
  return `${location.home_bay_id ?? ""}`.trim() || getConfiguredBayId();
}

async function runtimeSponsorHomeBays(
  sponsor_account_ids: string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(sponsor_account_ids.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return new Map();
  }
  const accounts = await getClusterAccountsByIds(uniqueIds);
  const result = new Map<string, string>();
  for (const account of accounts) {
    if (!account.account_id) continue;
    result.set(
      account.account_id,
      `${account.home_bay_id ?? ""}`.trim() || getConfiguredBayId(),
    );
  }
  return result;
}

function accountLocalClient(dest_bay: string) {
  return createInterBayAccountLocalClient({
    client: getInterBayFabricClient(),
    dest_bay,
  });
}

export async function reserveProjectRuntimeSlot(
  opts: ReserveProjectRuntimeSlotOptions,
): Promise<ReserveProjectRuntimeSlotResult> {
  const homeBay = await runtimeSponsorHomeBay(opts.sponsor_account_id);
  if (homeBay === getConfiguredBayId()) {
    return await reserveProjectRuntimeSlotLocal(opts);
  }
  return await accountLocalClient(homeBay).reserveProjectRuntimeSlot(opts);
}

export async function getProjectRuntimeSlotDenial({
  sponsor_account_id,
  project_id,
  client,
}: CheckProjectRuntimeSlotOptions): Promise<
  RuntimeSponsorSlotDenial | undefined
> {
  const homeBay = await runtimeSponsorHomeBay(sponsor_account_id);
  if (homeBay === getConfiguredBayId()) {
    return await getProjectRuntimeSlotDenialLocal({
      sponsor_account_id,
      project_id,
      client,
    });
  }
  const remote = accountLocalClient(homeBay);
  const [activeSlots, membership] = await Promise.all([
    remote.listProjectRuntimeSlots({ sponsor_account_id }),
    remote.getMembership({ account_id: sponsor_account_id }),
  ]);
  const limit = normalizePositiveInteger(
    getEffectiveMembershipUsageLimits(membership)
      .max_sponsored_running_projects,
  );
  return runtimeSponsorSlotDenialFromActiveSlots({
    sponsor_account_id,
    project_id,
    activeSlots,
    limit,
  });
}

export async function heartbeatProjectRuntimeSlot(
  opts: Parameters<typeof heartbeatProjectRuntimeSlotLocal>[0],
): Promise<boolean> {
  const homeBay = await runtimeSponsorHomeBay(opts.sponsor_account_id);
  if (homeBay === getConfiguredBayId()) {
    return await heartbeatProjectRuntimeSlotLocal(opts);
  }
  return await accountLocalClient(homeBay).heartbeatProjectRuntimeSlot(opts);
}

export async function heartbeatProjectRuntimeSlotsBatch({
  slots,
  ttl_ms,
}: {
  slots: ProjectRuntimeSlotHeartbeatInput[];
  ttl_ms?: number;
}): Promise<{ heartbeated: number }> {
  if (slots.length === 0) {
    return { heartbeated: 0 };
  }
  const homeBays = await runtimeSponsorHomeBays(
    slots.map((slot) => slot.sponsor_account_id),
  );
  const grouped = new Map<string, ProjectRuntimeSlotHeartbeatInput[]>();
  let missingHomeBay = 0;
  for (const slot of slots) {
    const homeBay = homeBays.get(slot.sponsor_account_id);
    if (!homeBay) {
      missingHomeBay += 1;
      continue;
    }
    const group = grouped.get(homeBay);
    if (group) {
      group.push(slot);
    } else {
      grouped.set(homeBay, [slot]);
    }
  }
  if (missingHomeBay > 0) {
    logger.warn(
      "skipping runtime slot heartbeats for unknown sponsor accounts",
      {
        skipped: missingHomeBay,
      },
    );
  }
  let heartbeated = 0;
  for (const [homeBay, batch] of grouped) {
    const result =
      homeBay === getConfiguredBayId()
        ? await heartbeatProjectRuntimeSlotsBatchLocal({ slots: batch, ttl_ms })
        : await accountLocalClient(homeBay).heartbeatProjectRuntimeSlotsBatch({
            slots: batch,
            ttl_ms,
          });
    heartbeated += result.heartbeated;
  }
  return { heartbeated };
}

export async function releaseProjectRuntimeSlot(
  opts: Parameters<typeof releaseProjectRuntimeSlotLocal>[0],
): Promise<boolean> {
  const homeBay = await runtimeSponsorHomeBay(opts.sponsor_account_id);
  if (homeBay === getConfiguredBayId()) {
    return await releaseProjectRuntimeSlotLocal(opts);
  }
  return await accountLocalClient(homeBay).releaseProjectRuntimeSlot(opts);
}

export async function releaseEndedProjectRuntimeSlot(
  opts: Parameters<typeof releaseEndedProjectRuntimeSlotLocal>[0],
): Promise<boolean> {
  const homeBay = await runtimeSponsorHomeBay(opts.sponsor_account_id);
  if (homeBay === getConfiguredBayId()) {
    return await releaseEndedProjectRuntimeSlotLocal(opts);
  }
  return await accountLocalClient(homeBay).releaseEndedProjectRuntimeSlot(opts);
}

export async function listProjectRuntimeSlots(
  opts: Parameters<typeof listProjectRuntimeSlotsLocal>[0],
): Promise<ProjectRuntimeSlot[]> {
  const homeBay = await runtimeSponsorHomeBay(opts.sponsor_account_id);
  if (homeBay === getConfiguredBayId()) {
    return await listProjectRuntimeSlotsLocal(opts);
  }
  return await accountLocalClient(homeBay).listProjectRuntimeSlots(opts);
}

export async function heartbeatActiveProjectRuntimeSlotsOnOwningBay(): Promise<{
  heartbeated: number;
  missing_sponsor: number;
  failed: number;
}> {
  const { rows } = await getPool().query<{
    project_id: string;
    runtime_sponsor_account_id?: string | null;
    usage_account_id?: string | null;
    course?: { type?: string; account_id?: string } | null;
    users?: Record<string, { group?: string }> | null;
    owning_bay_id?: string | null;
    host_id?: string | null;
    state?: { state?: string } | null;
  }>(
    `
      SELECT project_id, runtime_sponsor_account_id, usage_account_id, course,
             users, owning_bay_id, host_id, state
        FROM projects
       WHERE COALESCE(state->>'state', '') = ANY($1)
         AND COALESCE(deleted, false) IS NOT TRUE
    `,
    [ACTIVE_SLOT_STATES],
  );
  let heartbeated = 0;
  let missing_sponsor = 0;
  const { resolveRuntimeSponsorAccountId } = await import("./runtime-sponsor");
  const slots: ProjectRuntimeSlotHeartbeatInput[] = [];
  for (const row of rows) {
    const sponsor_account_id = resolveRuntimeSponsorAccountId(row);
    if (!sponsor_account_id) {
      missing_sponsor += 1;
      continue;
    }
    const state = row.state?.state === "starting" ? "starting" : "running";
    slots.push({
      sponsor_account_id,
      project_id: row.project_id,
      owning_bay_id: row.owning_bay_id ?? getConfiguredBayId(),
      host_id: row.host_id,
      state,
      metadata: {
        heartbeated_by: "owning-bay",
        owning_bay_id: row.owning_bay_id ?? getConfiguredBayId(),
      },
    });
  }
  let failed = 0;
  try {
    heartbeated = (
      await heartbeatProjectRuntimeSlotsBatch({
        slots,
        ttl_ms: HEARTBEAT_TTL_MS,
      })
    ).heartbeated;
  } catch (err) {
    failed = slots.length;
    logger.warn("failed to heartbeat project runtime slots batch", {
      count: slots.length,
      err: `${err}`,
    });
  }
  return { heartbeated, missing_sponsor, failed };
}

export function startProjectRuntimeSlotHeartbeat(): void {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    heartbeatActiveProjectRuntimeSlotsOnOwningBay().catch((err) => {
      logger.warn("project runtime slot heartbeat failed", { err: `${err}` });
    });
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}
