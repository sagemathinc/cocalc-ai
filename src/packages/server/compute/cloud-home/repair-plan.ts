/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// An admin's dry run of a cloud /home volume's HEAD repair: `sb-cloud
// repair-head --json` without --apply, which finds the newest snapshot that
// verifies and says what HEAD an apply would write. Applying a plan is not
// available: it is refused ("apply-unavailable") wherever it could start,
// until sb-cloud can make its write conditional on the exact HEAD the plan
// saw (--expect-head) and that build is reviewed and pinned.
//
// - A plan is compute work on the volume's VM (action
//   cloud_home_repair_plan), so it never runs at the same time as the VM's
//   start, saves or stop (one work item per VM at a time), and never holds
//   an RPC or a transaction while it verifies (minutes).
// - It runs on the bay that owns the volume, with a short-lived read-only
//   credential, the hub's pinned sb-cloud, its sandbox and limits (as for
//   retention). It writes nothing to the volume.
// - Only validated fields of sb-cloud's --json summary are kept (see
//   classifyRepairHeadPlan): never its output, paths, credentials or file
//   names. Snapshot ids are kept in full (64 hex).
// - A plan is refused for a volume that isn't a ready home volume with a
//   VM, or that a retention run holds; and while another plan of the volume
//   is queued or running.
// - Audit: requests, results and refusals are compute_resource_events rows
//   (resource kind cloud_volume), ids and fixed classes only.

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { isValidUUID } from "@cocalc/util/misc";
import isAdmin from "@cocalc/server/accounts/is-admin";
import { enqueueComputeWork } from "../db";
import {
  ComputeWorkLeaseLostError,
  computeWorkLeaseSql,
  currentComputeWorkLease,
  markCurrentComputeWorkLeaseLost,
} from "../work-lease";
import { recordCloudVolumeEvent } from "./audit";
import { getCloudHomeConfig, type CloudHomeConfig } from "./config";
import {
  assertCloudVolumeId,
  CLOUD_HOME_CREDENTIAL_TTL_SECONDS,
  mintCloudVolumeCredentials,
  retireCloudVolumeCredentials,
  type MintedCloudHomeCredentials,
} from "./credentials";
import { makeHubRunDir, spawnHubSbCloud } from "./hub-run";
import { pinnedSbCloudBinary, sbCloudBinaryPath } from "./lifecycle";
import { sanitizeSbCloudText } from "./sb-cloud";
import { sbCloudCredsFile } from "./vm-secrets";
import { getCloudVolumePassword } from "./volumes";

const logger = getLogger("server:compute:cloud-home:repair-plan");

export const REPAIR_PLAN_ACTION = "cloud_home_repair_plan";
/** never enqueued; refused if it ever reaches the worker (replay of old
 * work, a hand-made row) */
export const REPAIR_APPLY_ACTION = "cloud_home_repair_apply";
/** how long a finished plan is current */
export const REPAIR_PLAN_TTL_MS = 15 * 60_000;
/** a dry run verifies every candidate: bounded */
export const REPAIR_PLAN_TIMEOUT_MS = 60 * 60_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const ERROR_MAX_CHARS = 300;

export const APPLY_UNAVAILABLE =
  "apply-unavailable: applying a repair plan isn't available yet (it needs sb-cloud's conditional --expect-head); review the plan and repair by hand per the runbook";

/** Whether sb-cloud verified against the saved copy's own index list
 * (`index_source: "list"`). A verifier that reads every index file in the
 * store can pass a snapshot a cold pull can't restore (an index file the
 * list omits but the store still holds), so anything else, including no
 * field at all (builds without filtered verification), is "unverified":
 * never "nothing-to-repair", never a usable choice. */
function listVerified(json: any): boolean {
  return json?.index_source === "list";
}

/** An "unverified" plan: what it found, as diagnostics only. It keeps no
 * input an apply could use: no HEAD to write (would_set) and no HEAD
 * validator to bind one to. */
function unverified(
  plan: Partial<RepairPlanResult>,
  found: Pick<RepairPlanResult, "chosen" | "candidates">,
): RepairPlanResult {
  const { head_validator: _validator, would_set: _set, ...rest } = plan;
  return { ...rest, ...found, outcome: "unverified" };
}

export type RepairPlanOutcome =
  | "ok"
  | "nothing-to-repair"
  | "unverified"
  | "ambiguous"
  | "verify-failed"
  | "refused"
  | "error";

const HEAD_STATES = [
  "ok",
  "missing",
  "unreadable",
  "absent-snapshot",
  "fails-verification",
] as const;

export interface RepairHeadFound {
  state: (typeof HEAD_STATES)[number];
  snapshot_id?: string;
  generation?: number;
}

export interface RepairCandidate {
  snapshot_id: string;
  /** the snapshot's time (ISO) */
  time: string;
}

export interface RepairPlanResult {
  outcome: Exclude<RepairPlanOutcome, "refused">;
  head_found?: RepairHeadFound;
  /** opaque; kept on the server only (never in a response) */
  head_validator?: string;
  /** how the candidates were verified: always "full" for a plan */
  verify?: "full";
  chosen?: RepairCandidate;
  candidates?: RepairCandidate[];
  would_set?: { snapshot_id: string; generation: number };
  error?: string;
}

const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
/** an ETag or version id: printable, no spaces, bounded */
const VALIDATOR = /^[\x21-\x7e]{1,200}$/;
/** a snapshot's time: after 2000, before 3000 (seconds) */
const MIN_SECONDS = 946_684_800;
const MAX_SECONDS = 32_503_680_000;

function generationOf(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
}

function snapshotOf(value: unknown): string | undefined {
  return typeof value === "string" && SNAPSHOT_ID.test(value)
    ? value
    : undefined;
}

/** A candidate as the dry run reports it: a full id, a time in range, and
 * fully verified (verified: true). */
function candidateOf(value: any): RepairCandidate | undefined {
  const snapshot_id = snapshotOf(value?.snapshot);
  const seconds = value?.time;
  if (!snapshot_id || value?.verified !== true) return;
  if (
    !Number.isSafeInteger(seconds) ||
    seconds < MIN_SECONDS ||
    seconds >= MAX_SECONDS
  ) {
    return;
  }
  return { snapshot_id, time: new Date(seconds * 1000).toISOString() };
}

/** HEAD as the dry run found it, or undefined if malformed: a known
 * state; a HEAD that names a snapshot names it in full with a valid
 * generation (a safe nonnegative integer); an unreadable HEAD's generation,
 * if given, is valid too; a missing HEAD has neither. */
function headFoundOf(value: any): RepairHeadFound | undefined {
  const state = value?.state;
  if (!(HEAD_STATES as readonly string[]).includes(state)) return;
  const found: RepairHeadFound = { state };
  const hasGeneration = value?.generation != null;
  const generation = generationOf(value?.generation);
  if (hasGeneration && generation == null) return;
  if (state === "missing") {
    if (value?.snapshot != null || hasGeneration) return;
    return found;
  }
  if (state === "unreadable") {
    if (generation != null) found.generation = generation;
    return found;
  }
  const snapshot_id = snapshotOf(value?.snapshot);
  if (!snapshot_id || generation == null) return;
  found.snapshot_id = snapshot_id;
  found.generation = generation;
  return found;
}

function parseSummary(stdout: string): any {
  try {
    const value = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

const MALFORMED = "the dry run's output isn't a valid plan";

/** The plan from a dry run's exit code and --json summary (the pinned
 * sb-cloud's repair-head): only validated fields, and only from a summary
 * that is a dry run (applied: false), fully verified (verify: "full"), with
 * a HEAD it recognises. Anything else is an error, never a plan. */
export function classifyRepairHeadPlan(result: {
  exit_code: number;
  stdout: string;
}): RepairPlanResult {
  const json = parseSummary(result.stdout);
  if (!json) {
    return {
      outcome: "error",
      error:
        result.exit_code === -1
          ? "the dry run timed out or couldn't start"
          : `sb-cloud repair-head failed (exit ${result.exit_code})`,
    };
  }
  if (json.applied !== false) {
    // (a dry run never applies: whatever ran, it isn't ours to trust)
    return { outcome: "error", error: MALFORMED };
  }
  if (json.verify !== "full") return { outcome: "error", error: MALFORMED };
  const head_found = headFoundOf(json.head_found);
  if (!head_found) return { outcome: "error", error: MALFORMED };
  const plan: Partial<RepairPlanResult> = { head_found, verify: "full" };
  const validator = json.head_validator;
  if (typeof validator === "string" && VALIDATOR.test(validator)) {
    plan.head_validator = validator;
  }
  if (result.exit_code === 0) {
    // (an ambiguous choice never exits 0)
    if (json.ambiguous != null) {
      return { ...plan, outcome: "error", error: MALFORMED };
    }
    if (json.chosen == null && json.would_set == null) {
      if (head_found.state !== "ok") {
        return { ...plan, outcome: "error", error: MALFORMED };
      }
      return listVerified(json)
        ? { ...plan, outcome: "nothing-to-repair" }
        : unverified(plan, {});
    }
    // (a HEAD that verifies is never replaced in a dry run without
    //  --snapshot, which a plan never passes)
    if (head_found.state === "ok") {
      return { ...plan, outcome: "error", error: MALFORMED };
    }
    const chosen = candidateOf(json.chosen);
    const snapshot_id = snapshotOf(json.would_set?.snapshot);
    const generation = generationOf(json.would_set?.generation);
    if (
      !chosen ||
      !snapshot_id ||
      generation == null ||
      generation < 1 ||
      chosen.snapshot_id !== snapshot_id ||
      (head_found.generation != null && generation <= head_found.generation)
    ) {
      return { ...plan, outcome: "error", error: MALFORMED };
    }
    // (a choice verified other than against the saved copy's own index
    //  list proves nothing: see listVerified. Shown, but with no HEAD to
    //  write, so it can't be used as one)
    if (!listVerified(json)) {
      return unverified(plan, { chosen });
    }
    return {
      ...plan,
      outcome: "ok",
      chosen,
      would_set: { snapshot_id, generation },
    };
  }
  if (result.exit_code === 1 && Array.isArray(json.ambiguous)) {
    const chosen = candidateOf(json.chosen);
    const others = json.ambiguous.map(candidateOf);
    if (
      !chosen ||
      others.length === 0 ||
      others.some((c: RepairCandidate | undefined) => c == null)
    ) {
      return { ...plan, outcome: "error", error: MALFORMED };
    }
    // (candidates that passed only a verifier reading every index file in
    //  the store are no real choices either: shown, as unverified)
    const candidates = [chosen, ...(others as RepairCandidate[])];
    return listVerified(json)
      ? { ...plan, outcome: "ambiguous", candidates }
      : unverified(plan, { candidates });
  }
  if (
    result.exit_code === 1 &&
    json.chosen == null &&
    Array.isArray(json.rejected)
  ) {
    return { ...plan, outcome: "verify-failed" };
  }
  return {
    ...plan,
    outcome: "error",
    error: `sb-cloud repair-head failed (exit ${result.exit_code})`,
  };
}

/** argv of a dry run, for the pinned sb-cloud: `repair-head` takes no
 * volume argument (the volume is SBCLOUD_NAME in the environment), only
 * --apply (never passed), --verify and --snapshot, and the global --json.
 * No secret is ever on it. */
export function sbCloudRepairHeadPlanArgs(volume_id: string): string[] {
  // (the volume id is checked here, though it travels in the environment)
  assertCloudVolumeId(volume_id);
  return ["repair-head", "--verify", "full", "--json"];
}

export function sbCloudRepairPlanEnv(opts: {
  dir: string;
  bucket: string;
  volume_id: string;
}): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: join(opts.dir, "home"),
    SBCLOUD_CREDS: join(opts.dir, "creds"),
    SBCLOUD_PASSWORD_FILE: join(opts.dir, "password"),
    SBCLOUD_BUCKET: opts.bucket,
    SBCLOUD_NAME: assertCloudVolumeId(opts.volume_id),
    SBCLOUD_NO_KEY_CACHE: "1",
    SBCLOUD_HOST: "cocalc-hub",
  };
}

/** codes of a refused plan request (fixed, no customer data) */
export type RepairRefusalCode =
  | "not-owned-here"
  | "not-eligible"
  | "in-progress"
  | "invalid";

export class RepairRefused extends Error {
  code = "refused";
  constructor(
    message: string,
    public refusal: RepairRefusalCode = "not-eligible",
  ) {
    super(message);
  }
}

/** The same answer for a volume that doesn't exist and one another bay
 * owns: a refusal never tells whether a volume exists elsewhere. */
export const NOT_OWNED_HERE = "refused: no such cloud volume on this bay";

export class RepairApplyUnavailable extends Error {
  code = "apply-unavailable";
  constructor() {
    super(APPLY_UNAVAILABLE);
  }
}

/** Applying a plan: refused, always, in this version. */
export function refuseCloudVolumeRepairApply(): never {
  throw new RepairApplyUnavailable();
}

/** the WHERE of a volume a plan may run on (alias v): a home volume held
 * for a repair (an active hold), ready and not being deleted, owned here,
 * attached to a live VM also owned here, not under a retention run (which
 * also never claims a held volume) */
/** the volume-side predicates (alias v; $2: this bay) */
const PLANNABLE_VOLUME_SQL = `v.role='home' AND v.state='ready' AND v.vm_id IS NOT NULL
  AND v.password_encrypted IS NOT NULL AND v.owning_bay_id=$2
  AND v.delete_requested_at IS NULL
  AND v.repair_required_at IS NOT NULL AND v.repair_episode_id IS NOT NULL
  AND (v.retention_running_until IS NULL OR v.retention_running_until < NOW())`;
/** the VM-side predicates, on a joined VM row (alias vm; $2: this bay) */
const PLANNABLE_VM_SQL = `vm.deleted_at IS NULL AND vm.owning_bay_id=$2`;
const PLANNABLE_SQL = `${PLANNABLE_VOLUME_SQL}
  AND EXISTS (SELECT 1 FROM compute_vms vm
               WHERE vm.id=v.vm_id AND ${PLANNABLE_VM_SQL})`;

/** On the bay that owns the volume: record the admin's plan request and
 * queue its dry run on the volume's VM, in one transaction. Returns the
 * plan id. */
export async function requestCloudVolumeRepairPlan({
  actor_account_id,
  volume_id,
  edge_bay_id,
}: {
  actor_account_id: string;
  volume_id: string;
  /** the bay where the admin's request arrived (from the call's origin) */
  edge_bay_id?: string;
}): Promise<string> {
  if (!isValidUUID(volume_id)) {
    throw new RepairRefused(NOT_OWNED_HERE, "not-owned-here");
  }
  if (!isValidUUID(actor_account_id)) {
    throw new RepairRefused("invalid actor", "invalid");
  }
  const bay = getConfiguredBayId();
  const plan_id = randomUUID();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // (the volume's row, locked: its owner and its VM's must be this bay)
    const { rows: owned } = await client.query(
      `SELECT 1 FROM compute_cloud_volumes v
        WHERE v.id=$1 AND v.owning_bay_id=$2
          AND (v.vm_id IS NULL OR EXISTS (
                SELECT 1 FROM compute_vms vm
                 WHERE vm.id=v.vm_id AND vm.owning_bay_id=$2))
        FOR UPDATE OF v`,
      [volume_id, bay],
    );
    if (!owned.length)
      throw new RepairRefused(NOT_OWNED_HERE, "not-owned-here");
    const { rows } = await client.query(
      `SELECT v.id, v.vm_id, v.owner_account_id, v.repair_revision,
              v.repair_episode_id, vm.instance_generation
         FROM compute_cloud_volumes v
         JOIN compute_vms vm ON vm.id = v.vm_id
        WHERE v.id=$1 AND ${PLANNABLE_SQL}`,
      [volume_id, bay],
    );
    if (!rows[0]) {
      throw new RepairRefused(
        "refused: the volume isn't held for a repair, or isn't a ready home volume attached to a VM, or is being deleted, or a retention run holds it",
        "not-eligible",
      );
    }
    // (a plan is in progress only while its work is queued or running; one
    //  whose work ended without settling it, e.g. a crash, is settled here)
    const { rows: open } = await client.query(
      `SELECT p.id, p.actor_account_id,
              EXISTS (SELECT 1 FROM compute_resource_work w
                       WHERE w.idempotency_key = 'cloud-home-repair-plan:' || p.id
                         AND w.state IN ('queued','in_progress')) AS live
         FROM compute_cloud_volume_repair_plans p
        WHERE p.volume_id=$1 AND p.state IN ('queued','running')
        FOR UPDATE OF p`,
      [volume_id],
    );
    for (const row of open.filter((r) => !r.live)) {
      await settleStrandedPlan(
        client,
        `${row.id}`,
        volume_id,
        `${row.actor_account_id}`,
      );
    }
    const live = open.find((r) => r.live);
    if (live) {
      throw new RepairRefused(
        `${live.actor_account_id}` === actor_account_id
          ? `refused: your plan ${live.id} for this volume is still in progress; poll it`
          : "refused: a plan for this volume is already in progress",
        "in-progress",
      );
    }
    const v = rows[0];
    const vm_id = `${v.vm_id}`;
    await client.query(
      `INSERT INTO compute_cloud_volume_repair_plans
         (id, volume_id, vm_id, owning_bay_id, actor_account_id, mode, state,
          repair_revision, repair_episode_id, instance_generation, created)
       VALUES ($1, $2, $3, $4, $5, 'plan', 'queued', $6, $7, $8, NOW())`,
      [
        plan_id,
        volume_id,
        vm_id,
        bay,
        actor_account_id,
        v.repair_revision ?? 0,
        v.repair_episode_id,
        v.instance_generation ?? null,
      ],
    );
    // (the work, in the same transaction: a plan is never left without it)
    const work = await enqueueComputeWork({
      resource_id: vm_id,
      action: REPAIR_PLAN_ACTION,
      idempotency_key: `cloud-home-repair-plan:${plan_id}`,
      payload: { plan_id },
      dedupe: "queued",
      db: client,
    });
    if (!work) {
      throw new RepairRefused(
        "refused: a plan for this volume is already queued",
        "in-progress",
      );
    }
    await recordCloudVolumeEvent(
      {
        volume_id,
        action: "cloud_home_repair_plan_requested",
        status: "success",
        actor_kind: "admin",
        actor_account_id,
        idempotency_key: `cloud-home-repair-plan-requested:${plan_id}`,
        details: {
          plan_id,
          vm_id,
          owner_account_id: v.owner_account_id ?? null,
          repair_episode_id: `${v.repair_episode_id}`,
          repair_revision: `${v.repair_revision ?? 0}`,
          edge_bay_id: edge_bay_id ?? bay,
        },
      },
      client,
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return plan_id;
}

/** The admin's view of a plan (allowlisted fields only; the head validator
 * stays on the server), or undefined: only on the bay that owns it, for its
 * volume and the admin who asked for it. */
export async function getCloudVolumeRepairPlan(
  plan_id: string,
  {
    volume_id,
    actor_account_id,
  }: { volume_id?: string; actor_account_id?: string } = {},
) {
  if (!isValidUUID(plan_id)) return undefined;
  const { rows } = await getPool().query(
    `SELECT id, volume_id, vm_id, owning_bay_id, state, outcome,
            repair_revision, head_found, verify, chosen, candidates,
            would_set, error, created, finished_at, expires
       FROM compute_cloud_volume_repair_plans
      WHERE id=$1 AND owning_bay_id=$2
        AND ($3::uuid IS NULL OR volume_id=$3::uuid)
        AND ($4::uuid IS NULL OR actor_account_id=$4::uuid)`,
    [
      plan_id,
      getConfiguredBayId(),
      volume_id ?? null,
      actor_account_id ?? null,
    ],
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    plan_id: `${row.id}`,
    volume_id: `${row.volume_id}`,
    vm_id: `${row.vm_id}`,
    owning_bay_id: `${row.owning_bay_id}`,
    state: row.state as "queued" | "running" | "done",
    outcome: (row.outcome ?? null) as RepairPlanOutcome | null,
    // (a decimal string: a bigint)
    revision: `${row.repair_revision}`,
    head_found: row.head_found ?? null,
    verify: (row.verify ?? null) as "full" | null,
    chosen: row.chosen ?? null,
    candidates: row.candidates ?? null,
    would_set: row.would_set ?? null,
    error: row.error ?? null,
    created: row.created,
    finished_at: row.finished_at ?? null,
    expires: row.expires ?? null,
    // (no plan can be applied in this version)
    apply: "unavailable" as const,
  };
}

type Settled = RepairPlanResult | { outcome: "refused"; error: string };

const INTERRUPTED = "the dry run was interrupted; request a new plan";

/** A plan whose work ended without settling it: settled as interrupted
 * (in the caller's transaction), with its audit row. */
async function settleStrandedPlan(
  db: { query: (sql: string, params?: any[]) => Promise<any> },
  plan_id: string,
  volume_id: string,
  /** the admin who asked for the plan */
  actor_account_id: string,
): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE compute_cloud_volume_repair_plans
        SET state='done', outcome='error', error=$2, finished_at=NOW(),
            expires=NOW()
      WHERE id=$1 AND state <> 'done'`,
    [plan_id, INTERRUPTED],
  );
  if (!rowCount) return;
  await recordCloudVolumeEvent(
    {
      volume_id,
      action: "cloud_home_repair_plan_done",
      status: "failure",
      actor_kind: "worker",
      actor_account_id,
      idempotency_key: `cloud-home-repair-plan-done:${plan_id}`,
      details: { plan_id, outcome: "error", interrupted: true },
    },
    db as any,
  );
}

/** Record a plan's result: under the current work lease (a reclaimed
 * attempt commits nothing), once. Returns whether it was recorded. */
async function finishPlan(
  plan_id: string,
  result: Settled,
  current?: { row: PlanRow; bay: string },
): Promise<boolean> {
  const plan = result as RepairPlanResult;
  const params = [
    plan_id,
    result.outcome,
    plan.head_found ? JSON.stringify(plan.head_found) : null,
    plan.head_validator ?? null,
    plan.chosen ? JSON.stringify(plan.chosen) : null,
    plan.candidates ? JSON.stringify(plan.candidates) : null,
    plan.would_set ? JSON.stringify(plan.would_set) : null,
    result.error
      ? sanitizeSbCloudText(result.error).slice(0, ERROR_MAX_CHARS)
      : null,
    REPAIR_PLAN_TTL_MS,
    plan.verify ?? null,
  ];
  const lease = computeWorkLeaseSql(params.length + 1);
  const update = `${lease.cte} UPDATE compute_cloud_volume_repair_plans
        SET state='done', outcome=$2, head_found=$3::jsonb, head_validator=$4,
            chosen=$5::jsonb, candidates=$6::jsonb, would_set=$7::jsonb,
            error=$8, finished_at=NOW(), verify=$10,
            expires=NOW() + ($9::bigint * interval '1 millisecond')
      WHERE id=$1 AND state <> 'done'${lease.clause}`;
  if (!current || result.outcome === "refused" || result.outcome === "error") {
    const { rowCount } = await getPool().query(update, [
      ...params,
      ...lease.values,
    ]);
    return !!rowCount;
  }
  // A result is recorded only while the volume is still as planned: the
  // check and the record in one short transaction, with the volume's and
  // its VM's rows locked (FOR SHARE), so a re-mark, a move or a new instance
  // either came first (the check fails: nothing recorded) or waits until
  // the record commits. No lock is held over the run.
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // (every predicate on the locked rows themselves, no subquery: a change
    //  committed while this waits for a lock is seen)
    const { rows } = await client.query(
      `SELECT v.id FROM compute_cloud_volumes v
         JOIN compute_vms vm ON vm.id = v.vm_id
        WHERE v.id=$1 AND ${PLANNABLE_VOLUME_SQL} AND ${PLANNABLE_VM_SQL}
          AND v.vm_id=$3 AND v.repair_revision=$4 AND v.repair_episode_id=$6
          AND vm.instance_generation IS NOT DISTINCT FROM $5::bigint
        FOR SHARE OF v, vm`,
      [
        current.row.volume_id,
        current.bay,
        current.row.vm_id,
        current.row.repair_revision,
        current.row.instance_generation,
        current.row.repair_episode_id,
      ],
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      throw new PlanStale();
    }
    // (then the plan's row: the request path's order, volume then plan)
    await client.query(
      "SELECT 1 FROM compute_cloud_volume_repair_plans WHERE id=$1 FOR UPDATE",
      [plan_id],
    );
    const { rowCount } = await client.query(update, [
      ...params,
      ...lease.values,
    ]);
    await client.query("COMMIT");
    return !!rowCount;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The volume changed between the run and its record. */
class PlanStale extends Error {
  constructor() {
    super("stale plan");
  }
}

/** The current work lease is still this attempt's (true without one). */
async function leaseHeld(): Promise<boolean> {
  const current = currentComputeWorkLease();
  if (!current) return true;
  // (lost, e.g. a failed heartbeat, or completed: not this attempt's any
  //  more, whatever the row says)
  if (current.lost || current.completed) return false;
  const { rows } = await getPool().query(
    `SELECT 1 FROM compute_resource_work
      WHERE id=$1 AND state='in_progress' AND locked_by=$2 AND attempt=$3`,
    [current.id, current.worker_id, current.attempt],
  );
  if (!rows.length) markCurrentComputeWorkLeaseLost();
  return rows.length > 0;
}

export interface RepairPlanDeps {
  config: () => Promise<CloudHomeConfig | undefined>;
  binary: () => Promise<{ path: string; sha256: string }>;
  runner: (opts: {
    binary: string;
    args: string[];
    env: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<{ exit_code: number; stdout: string }>;
  mint: typeof mintCloudVolumeCredentials;
  retire: typeof retireCloudVolumeCredentials;
  isAdmin: (account_id: string) => Promise<boolean>;
  /** how often the lease is checked while sb-cloud runs (killed if lost) */
  leaseCheckMs: number;
}

const defaultDeps: RepairPlanDeps = {
  config: getCloudHomeConfig,
  binary: async () => {
    const { sha256 } = await pinnedSbCloudBinary();
    return { path: sbCloudBinaryPath(), sha256 };
  },
  runner: (opts) =>
    spawnHubSbCloud({ ...opts, maxStdoutBytes: MAX_STDOUT_BYTES }),
  mint: mintCloudVolumeCredentials,
  retire: retireCloudVolumeCredentials,
  isAdmin: (account_id) => isAdmin(account_id),
  leaseCheckMs: 30_000,
};

interface PlanRow {
  id: string;
  volume_id: string;
  vm_id: string;
  actor_account_id: string;
  state: "queued" | "running" | "done";
  repair_revision: number | string;
  repair_episode_id: string;
  instance_generation: number | string | null;
}

const CHANGED =
  "the volume changed since the plan was requested (its hold ended or was marked again, it moved, was detached or deleted, its VM has a new instance, or a retention run holds it): request a new plan";

/** The worker's handling of repair work (compute work on a VM): a plan's
 * dry run, or a refused apply. Never throws: its failures are the plan's
 * outcome, and never the VM's state or error. */
export async function runCloudVolumeRepairWork(
  row: { resource_id: string; action: string; payload?: any },
  overrides: Partial<RepairPlanDeps> = {},
): Promise<void> {
  try {
    if (row.action === REPAIR_APPLY_ACTION) {
      await refuseCloudVolumeRepairApplyWork({
        vm_id: row.resource_id,
        payload: row.payload,
      });
      return;
    }
    const plan_id = row.payload?.plan_id;
    if (typeof plan_id !== "string" || !isValidUUID(plan_id)) return;
    await runCloudVolumeRepairPlan(plan_id, row.resource_id, overrides);
  } catch (err) {
    // (anything else: the plan is settled as an error under this attempt's
    //  lease if it can be; else the next request for the volume settles it,
    //  as its work is over)
    const plan_id = row.payload?.plan_id;
    if (typeof plan_id === "string" && isValidUUID(plan_id)) {
      const failed: Settled = { outcome: "error", error: "the dry run failed" };
      const settled = await finishPlan(plan_id, failed).catch(() => false);
      if (settled) {
        // (its lasting record, as for every other way a plan ends)
        const { rows } = await getPool()
          .query(
            `SELECT id, volume_id, vm_id, actor_account_id, state, repair_revision,
                    repair_episode_id, instance_generation
               FROM compute_cloud_volume_repair_plans WHERE id=$1`,
            [plan_id],
          )
          .catch(() => ({ rows: [] as any[] }));
        if (rows[0]) await auditDone(rows[0], failed);
      }
    }
    logger.warn("cloud /home repair work failed", {
      vm_id: row.resource_id,
      action: row.action,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        ERROR_MAX_CHARS,
      ),
    });
  }
}

/** A plan's dry run, by the work on `resource_id` (the plan's VM). */
export async function runCloudVolumeRepairPlan(
  plan_id: string,
  resource_id: string,
  overrides: Partial<RepairPlanDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const bay = getConfiguredBayId();
  const { rows } = await getPool().query(
    `SELECT id, volume_id, vm_id, actor_account_id, state, repair_revision,
            repair_episode_id, instance_generation
       FROM compute_cloud_volume_repair_plans
      WHERE id=$1 AND owning_bay_id=$2 AND mode='plan'`,
    [plan_id, bay],
  );
  const plan = rows[0] as PlanRow | undefined;
  if (!plan || plan.state === "done") return;
  const settle = async (result: Settled) => {
    try {
      let recorded: Settled = result;
      let done: boolean;
      try {
        done = await finishPlan(plan_id, result, { row: plan, bay });
      } catch (err) {
        if (!(err instanceof PlanStale)) throw err;
        // (the volume changed between the run and the record)
        recorded = { outcome: "refused", error: CHANGED };
        done = await finishPlan(plan_id, recorded);
      }
      if (done) await auditDone(plan, recorded);
    } catch (err) {
      // (this attempt was replaced: it records nothing; its successor
      //  settles the plan)
      if (err instanceof ComputeWorkLeaseLostError) return;
      throw err;
    }
  };
  if (`${plan.vm_id}` !== resource_id) {
    // (work for another VM than the plan's: never runs it)
    return await settle({
      outcome: "refused",
      error: "the work was for another VM than the plan's",
    });
  }
  if (plan.state === "running") {
    // (an earlier attempt started it and was replaced, e.g. a crash: never
    //  run twice; settled under this attempt's lease)
    return await settle({ outcome: "error", error: INTERRUPTED });
  }
  // (claimed under the work lease: a reclaimed attempt can't start it)
  const lease = computeWorkLeaseSql(2);
  const claimed = await getPool().query(
    `${lease.cte} UPDATE compute_cloud_volume_repair_plans
        SET state='running', started_at=NOW()
      WHERE id=$1 AND state='queued'${lease.clause}`,
    [plan_id, ...lease.values],
  );
  if (!claimed.rowCount) return;
  let result: Settled;
  try {
    result = await dryRun(plan, bay, deps);
  } catch (err) {
    logger.warn("cloud /home repair plan could not run", {
      plan_id,
      volume_id: plan.volume_id,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        ERROR_MAX_CHARS,
      ),
    });
    result = { outcome: "error", error: "the dry run couldn't run" };
  }
  // (a result is recorded only if the volume is still as planned: never a
  //  stale success)
  if (result.outcome !== "refused" && !(await stillPlannable(plan, bay))) {
    result = { outcome: "refused", error: CHANGED };
  }
  await settle(result);
}

async function auditDone(plan: PlanRow, result: Settled): Promise<void> {
  const chosen = (result as RepairPlanResult).chosen;
  await recordCloudVolumeEvent({
    volume_id: `${plan.volume_id}`,
    action: "cloud_home_repair_plan_done",
    status: result.outcome === "ok" ? "success" : "failure",
    actor_kind: "worker",
    actor_account_id: plan.actor_account_id,
    idempotency_key: `cloud-home-repair-plan-done:${plan.id}`,
    details: {
      plan_id: `${plan.id}`,
      outcome: result.outcome,
      chosen: chosen?.snapshot_id ?? null,
      chosen_time: chosen?.time ?? null,
    },
  }).catch((err) =>
    logger.error("cloud /home repair plan audit not recorded", {
      plan_id: plan.id,
      err: `${err}`.slice(0, 200),
    }),
  );
}

/** The volume as the plan was requested for, still: plannable (held, in
 * the same hold episode, at the same repair revision), attached to the
 * same VM, at the same VM instance generation (else the work is stale and
 * sb-cloud never runs, or its result isn't recorded). */
async function stillPlannable(plan: PlanRow, bay: string) {
  const { rows } = await getPool().query(
    `SELECT v.id, v.bucket, v.role, v.owning_bay_id FROM compute_cloud_volumes v
      WHERE v.id=$1 AND ${PLANNABLE_SQL}
        AND v.vm_id=$3 AND v.repair_revision=$4 AND v.repair_episode_id=$6
        AND EXISTS (SELECT 1 FROM compute_vms vm
                     WHERE vm.id=v.vm_id
                       AND vm.instance_generation IS NOT DISTINCT FROM $5::bigint)`,
    [
      plan.volume_id,
      bay,
      plan.vm_id,
      plan.repair_revision,
      plan.instance_generation,
      plan.repair_episode_id,
    ],
  );
  return rows[0] as
    | { id: string; bucket: string; role: "home"; owning_bay_id: string }
    | undefined;
}

async function dryRun(
  plan: PlanRow,
  bay: string,
  deps: RepairPlanDeps,
): Promise<Settled> {
  const volume_id = `${plan.volume_id}`;
  const vm_id = `${plan.vm_id}`;
  // (the admin who asked must still be one)
  if (!(await deps.isAdmin(`${plan.actor_account_id}`))) {
    return {
      outcome: "refused",
      error: "the admin who asked for this plan is no longer a site admin",
    };
  }
  const volume = await stillPlannable(plan, bay);
  if (!volume) return { outcome: "refused", error: CHANGED };
  const config = await deps.config();
  if (!config)
    return { outcome: "error", error: "cloud /home isn't configured" };
  const binary = await deps.binary();
  let dir: string | undefined;
  let creds: MintedCloudHomeCredentials | undefined;
  const abort = new AbortController();
  let watch: ReturnType<typeof setInterval> | undefined;
  try {
    dir = await makeHubRunDir("repair-plan");
    const env = sbCloudRepairPlanEnv({
      dir,
      bucket: volume.bucket,
      volume_id,
    });
    await mkdir(env.HOME, { mode: 0o700 });
    // (a dry run only reads)
    creds = await deps.mint({
      r2: config.r2,
      bucket: volume.bucket,
      volume_id,
      role: volume.role,
      vm_id,
      reason: "repair-plan",
      permission: "object-read-only",
      ttl_seconds: CLOUD_HOME_CREDENTIAL_TTL_SECONDS,
    });
    await writeFile(
      env.SBCLOUD_CREDS,
      sbCloudCredsFile({
        account_id: config.r2.account_id,
        credentials: creds,
      }),
      { mode: 0o600, flag: "wx" },
    );
    await writeFile(
      env.SBCLOUD_PASSWORD_FILE,
      await getCloudVolumePassword(volume),
      { mode: 0o600, flag: "wx" },
    );
    // (immediately before the run: still as planned, still this attempt's)
    if (!(await stillPlannable(plan, bay))) {
      return { outcome: "refused", error: CHANGED };
    }
    if (!(await leaseHeld())) {
      return { outcome: "error", error: "the work lease was lost" };
    }
    // (killed if the lease is lost while it runs)
    // (killed if the lease is lost, or can't be checked)
    watch = setInterval(() => {
      leaseHeld().then(
        (held) => {
          if (!held) abort.abort();
        },
        () => abort.abort(),
      );
    }, deps.leaseCheckMs);
    const result = await deps.runner({
      binary: binary.path,
      args: sbCloudRepairHeadPlanArgs(volume_id),
      env,
      timeoutMs: REPAIR_PLAN_TIMEOUT_MS,
      signal: abort.signal,
    });
    if (abort.signal.aborted) {
      return { outcome: "error", error: "the work lease was lost" };
    }
    return classifyRepairHeadPlan(result);
  } finally {
    if (watch) clearInterval(watch);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (creds) {
      await deps
        .retire({
          credentials: creds,
          parent_access_key_id: config.r2.parent_access_key_id,
          bucket: volume.bucket,
          volume_id,
          role: volume.role,
          vm_id,
          reason: "repair-plan",
          permission: "object-read-only",
        })
        .catch(() => {});
    }
  }
}

/** Work asking to apply a plan reached the worker (it is never queued in
 * this version): refused, recorded, never run. */
export async function refuseCloudVolumeRepairApplyWork(opts: {
  vm_id: string;
  payload: any;
}): Promise<void> {
  const volume_id = opts.payload?.volume_id;
  logger.warn("cloud /home repair apply work refused: apply-unavailable", {
    vm_id: opts.vm_id,
  });
  if (typeof volume_id === "string" && isValidUUID(volume_id)) {
    await recordCloudVolumeEvent({
      volume_id,
      action: "cloud_home_repair_apply_refused",
      status: "failure",
      actor_kind: "worker",
      idempotency_key: `cloud-home-repair-apply-refused:${randomUUID()}`,
      details: { outcome: "apply-unavailable", vm_id: opts.vm_id },
    }).catch(() => {});
  }
}
