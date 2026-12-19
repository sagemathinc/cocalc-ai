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
/** a plan queued or running longer than this is not "in progress" any
 * more (its work was lost, e.g. a crash before it was queued) */
const REPAIR_PLAN_STALE_MS = 2 * REPAIR_PLAN_TIMEOUT_MS;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const ERROR_MAX_CHARS = 300;

export const APPLY_UNAVAILABLE =
  "apply-unavailable: applying a repair plan isn't available yet (it needs sb-cloud's conditional --expect-head); review the plan and repair by hand per the runbook";

export type RepairPlanOutcome =
  | "ok"
  | "nothing-to-repair"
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
  /** opaque; admin summary only */
  head_validator?: string;
  chosen?: RepairCandidate;
  candidates?: RepairCandidate[];
  would_set?: { snapshot_id: string; generation: number };
  error?: string;
}

const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
/** an ETag or version id: printable, no spaces, bounded */
const VALIDATOR = /^[\x21-\x7e]{1,200}$/;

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

function candidateOf(value: any): RepairCandidate | undefined {
  const snapshot_id = snapshotOf(value?.snapshot);
  const seconds = value?.time;
  if (!snapshot_id || !Number.isSafeInteger(seconds) || seconds < 0) return;
  return { snapshot_id, time: new Date(seconds * 1000).toISOString() };
}

function headFoundOf(value: any): RepairHeadFound | undefined {
  const state = value?.state;
  if (!(HEAD_STATES as readonly string[]).includes(state)) return;
  const found: RepairHeadFound = { state };
  const snapshot_id = snapshotOf(value?.snapshot);
  if (snapshot_id) found.snapshot_id = snapshot_id;
  const generation = generationOf(value?.generation);
  if (generation != null) found.generation = generation;
  return found;
}

function parseSummary(stdout: string): any {
  try {
    const value = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The plan from a dry run's exit code and --json summary: only validated
 * fields (full snapshot ids, safe integers, known states), nothing else. */
export function classifyRepairHeadPlan(result: {
  exit_code: number;
  stdout: string;
}): RepairPlanResult {
  const json = parseSummary(result.stdout);
  const plan: Partial<RepairPlanResult> = {};
  const head_found = headFoundOf(json?.head_found);
  if (head_found) plan.head_found = head_found;
  const validator = json?.head_validator;
  if (typeof validator === "string" && VALIDATOR.test(validator)) {
    plan.head_validator = validator;
  }
  const chosen = candidateOf(json?.chosen);
  if (result.exit_code === 0 && json) {
    if (json.applied === true) {
      // (a dry run never applies: whatever ran, it isn't ours to trust)
      return { ...plan, outcome: "error", error: "unexpected apply" };
    }
    const snapshot_id = snapshotOf(json.would_set?.snapshot);
    const generation = generationOf(json.would_set?.generation);
    if (snapshot_id && generation != null && chosen) {
      if (chosen.snapshot_id !== snapshot_id) {
        return { ...plan, outcome: "error", error: "inconsistent plan" };
      }
      return {
        ...plan,
        outcome: "ok",
        chosen,
        would_set: { snapshot_id, generation },
      };
    }
    if (head_found?.state === "ok" && json.would_set == null) {
      return { ...plan, outcome: "nothing-to-repair" };
    }
    return { ...plan, outcome: "error", error: "malformed plan" };
  }
  if (Array.isArray(json?.ambiguous) && json.ambiguous.length > 0 && chosen) {
    const others = json.ambiguous.map(candidateOf);
    if (others.every((c: RepairCandidate | undefined) => c != null)) {
      return {
        ...plan,
        outcome: "ambiguous",
        candidates: [chosen, ...(others as RepairCandidate[])],
      };
    }
    return { ...plan, outcome: "error", error: "malformed plan" };
  }
  if (json && json.chosen == null && Array.isArray(json.rejected)) {
    return { ...plan, outcome: "verify-failed" };
  }
  return {
    ...plan,
    outcome: "error",
    error:
      result.exit_code === -1
        ? "the dry run timed out or couldn't start"
        : `sb-cloud repair-head failed (exit ${result.exit_code})`,
  };
}

/** argv of a dry run: no secret, never --apply. */
export function sbCloudRepairHeadPlanArgs(volume_id: string): string[] {
  return ["repair-head", assertCloudVolumeId(volume_id), "--json"];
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

/** the WHERE of a volume a plan may run on (alias v): a ready home volume
 * owned here, attached to a live VM also owned here, not under a
 * retention run */
const PLANNABLE_SQL = `v.role='home' AND v.state='ready' AND v.vm_id IS NOT NULL
  AND v.password_encrypted IS NOT NULL AND v.owning_bay_id=$2
  AND (v.retention_running_until IS NULL OR v.retention_running_until < NOW())
  AND EXISTS (SELECT 1 FROM compute_vms vm
               WHERE vm.id=v.vm_id AND vm.deleted_at IS NULL
                 AND vm.owning_bay_id=$2)`;

/** On the bay that owns the volume: record the admin's plan request and
 * queue its dry run on the volume's VM. Returns the plan id. */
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
  let vm_id: string;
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
      `SELECT v.id, v.vm_id, v.repair_revision, vm.instance_generation
         FROM compute_cloud_volumes v
         JOIN compute_vms vm ON vm.id = v.vm_id
        WHERE v.id=$1 AND ${PLANNABLE_SQL}`,
      [volume_id, bay],
    );
    if (!rows[0]) {
      throw new RepairRefused(
        "refused: the volume isn't a ready home volume attached to a VM, or a retention run holds it",
        "not-eligible",
      );
    }
    const { rows: active } = await client.query(
      `SELECT 1 FROM compute_cloud_volume_repair_plans
        WHERE volume_id=$1 AND state IN ('queued','running')
          AND created > NOW() - ($2::bigint * interval '1 millisecond')`,
      [volume_id, REPAIR_PLAN_STALE_MS],
    );
    if (active.length) {
      throw new RepairRefused(
        "refused: a plan for this volume is already in progress",
        "in-progress",
      );
    }
    vm_id = `${rows[0].vm_id}`;
    await client.query(
      `INSERT INTO compute_cloud_volume_repair_plans
         (id, volume_id, vm_id, owning_bay_id, actor_account_id, mode, state,
          repair_revision, instance_generation, created)
       VALUES ($1, $2, $3, $4, $5, 'plan', 'queued', $6, $7, NOW())`,
      [
        plan_id,
        volume_id,
        vm_id,
        bay,
        actor_account_id,
        rows[0].repair_revision ?? 0,
        rows[0].instance_generation ?? null,
      ],
    );
    await recordCloudVolumeEvent(
      {
        volume_id,
        action: "cloud_home_repair_plan_requested",
        status: "success",
        actor_kind: "admin",
        actor_account_id,
        idempotency_key: `cloud-home-repair-plan-requested:${plan_id}`,
        details: { plan_id, vm_id, edge_bay_id: edge_bay_id ?? bay },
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
  const work = await enqueueComputeWork({
    resource_id: vm_id,
    action: REPAIR_PLAN_ACTION,
    idempotency_key: `cloud-home-repair-plan:${plan_id}`,
    payload: { plan_id },
    dedupe: "queued",
  });
  if (!work) {
    await finishPlan(plan_id, {
      outcome: "error",
      error: "the dry run couldn't be queued; try again",
    });
  }
  return plan_id;
}

/** The admin's view of a plan (allowlisted fields only), or undefined:
 * only on the bay that owns it, for its volume and the admin who asked for
 * it. */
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
            repair_revision, head_found, head_validator, chosen, candidates,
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
    head_validator: row.head_validator ?? null,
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

async function finishPlan(
  plan_id: string,
  result: RepairPlanResult | { outcome: "refused"; error: string },
): Promise<boolean> {
  const plan = result as RepairPlanResult;
  const { rowCount } = await getPool().query(
    `UPDATE compute_cloud_volume_repair_plans
        SET state='done', outcome=$2, head_found=$3::jsonb, head_validator=$4,
            chosen=$5::jsonb, candidates=$6::jsonb, would_set=$7::jsonb,
            error=$8, finished_at=NOW(),
            expires=NOW() + ($9::bigint * interval '1 millisecond')
      WHERE id=$1 AND state <> 'done'`,
    [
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
    ],
  );
  return !!rowCount;
}

export interface RepairPlanDeps {
  config: () => Promise<CloudHomeConfig | undefined>;
  binary: () => Promise<{ path: string; sha256: string }>;
  runner: (opts: {
    binary: string;
    args: string[];
    env: Record<string, string>;
    timeoutMs: number;
  }) => Promise<{ exit_code: number; stdout: string }>;
  mint: typeof mintCloudVolumeCredentials;
  retire: typeof retireCloudVolumeCredentials;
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
};

/** The worker's run of a queued plan (compute work on the volume's VM).
 * Never throws for the plan's own failures: they are its outcome. */
export async function runCloudVolumeRepairPlan(
  plan_id: string,
  overrides: Partial<RepairPlanDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const bay = getConfiguredBayId();
  // (claimed under the work lease: a reclaimed attempt can't start it)
  const lease = computeWorkLeaseSql(2);
  const { rows } = await getPool().query(
    `${lease.cte} UPDATE compute_cloud_volume_repair_plans
        SET state='running', started_at=NOW()
      WHERE id=$1 AND state='queued' AND mode='plan'${lease.clause}
      RETURNING volume_id, vm_id, actor_account_id, repair_revision,
                instance_generation`,
    [plan_id, ...lease.values],
  );
  const plan = rows[0];
  if (!plan) {
    if (currentComputeWorkLease()) {
      const { rows: held } = await getPool().query(
        `SELECT 1 FROM compute_resource_work
          WHERE id=$1 AND state='in_progress' AND locked_by=$2 AND attempt=$3`,
        lease.values,
      );
      if (!held.length) {
        markCurrentComputeWorkLeaseLost();
        throw new ComputeWorkLeaseLostError();
      }
    }
    return; // (done or running already: nothing to do)
  }
  const volume_id = `${plan.volume_id}`;
  let result: RepairPlanResult | { outcome: "refused"; error: string };
  try {
    result = await dryRun(
      {
        volume_id,
        vm_id: `${plan.vm_id}`,
        repair_revision: plan.repair_revision,
        instance_generation: plan.instance_generation,
      },
      bay,
      deps,
    );
  } catch (err) {
    logger.warn("cloud /home repair plan could not run", {
      plan_id,
      volume_id,
      err: sanitizeSbCloudText(`${(err as Error)?.message ?? err}`).slice(
        0,
        ERROR_MAX_CHARS,
      ),
    });
    result = { outcome: "error", error: "the dry run couldn't run" };
  }
  if (await finishPlan(plan_id, result)) {
    await recordCloudVolumeEvent({
      volume_id,
      action: "cloud_home_repair_plan_done",
      status: result.outcome === "ok" ? "success" : "failure",
      actor_kind: "worker",
      actor_account_id: plan.actor_account_id,
      idempotency_key: `cloud-home-repair-plan-done:${plan_id}`,
      details: {
        plan_id,
        outcome: result.outcome,
        chosen: (result as RepairPlanResult).chosen?.snapshot_id ?? null,
      },
    }).catch((err) =>
      logger.error("cloud /home repair plan audit not recorded", {
        plan_id,
        err: `${err}`.slice(0, 200),
      }),
    );
  }
}

/** The volume as the plan was requested for, still: plannable, attached
 * to the same VM, at the same repair revision and VM instance generation
 * (else the work is stale and sb-cloud never runs). */
async function stillPlannable(
  plan: {
    volume_id: string;
    vm_id: string;
    repair_revision: number | string;
    instance_generation: number | string | null;
  },
  bay: string,
) {
  const { rows } = await getPool().query(
    `SELECT v.id, v.bucket, v.role, v.owning_bay_id FROM compute_cloud_volumes v
      WHERE v.id=$1 AND ${PLANNABLE_SQL}
        AND v.vm_id=$3 AND v.repair_revision=$4
        AND EXISTS (SELECT 1 FROM compute_vms vm
                     WHERE vm.id=v.vm_id
                       AND vm.instance_generation IS NOT DISTINCT FROM $5::bigint)`,
    [
      plan.volume_id,
      bay,
      plan.vm_id,
      plan.repair_revision,
      plan.instance_generation,
    ],
  );
  return rows[0] as
    | { id: string; bucket: string; role: "home"; owning_bay_id: string }
    | undefined;
}

async function dryRun(
  plan: {
    volume_id: string;
    vm_id: string;
    repair_revision: number | string;
    instance_generation: number | string | null;
  },
  bay: string,
  deps: RepairPlanDeps,
): Promise<RepairPlanResult | { outcome: "refused"; error: string }> {
  const { volume_id, vm_id } = plan;
  const volume = await stillPlannable(plan, bay);
  if (!volume) {
    return {
      outcome: "refused",
      error:
        "the volume changed since the plan was requested (moved, detached, deleted, held again, a new VM instance, or a retention run): request a new plan",
    };
  }
  const config = await deps.config();
  if (!config)
    return { outcome: "error", error: "cloud /home isn't configured" };
  const binary = await deps.binary();
  let dir: string | undefined;
  let creds: MintedCloudHomeCredentials | undefined;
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
    const result = await deps.runner({
      binary: binary.path,
      args: sbCloudRepairHeadPlanArgs(volume_id),
      env,
      timeoutMs: REPAIR_PLAN_TIMEOUT_MS,
    });
    return classifyRepairHeadPlan(result);
  } finally {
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
