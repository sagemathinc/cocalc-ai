/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A deleted account's managed VMs and cloud /home volumes on this bay
// (docs/managed-vm-cloud-home.md, "Deletion" and "Multibay"):
//
// - On the account's home bay, account deletion does both in the
//   transaction that marks the account deleted (accounts/delete.ts): the
//   volumes are crypto-shredded (deletion.ts) and the VMs marked for
//   deletion, with delete work queued (requestAccountVmDeletion).
// - Every bay's worker also runs sweepDeletedAccountCompute: a live VM or a
//   volume on this bay whose owner is deleted gets the same treatment. That
//   covers resources on a bay other than the account's home bay (e.g. after
//   a rehome, or a VM placed on another bay). The bay learns of the
//   deletion from its own accounts row (deleted=true is set only by the
//   deletion itself), or, for an account homed elsewhere, by asking other
//   bays what their accounts row says (account facts:
//   accountDeletionState): the directory's home bay, following home_bay_id
//   across rehomes; once the deletion removed the directory entry, the bay
//   this bay's row names, then every bay. Only the authoritative home bay's
//   deleted=true counts (remoteAccountDeleted); anything ambiguous is
//   retried, never shredded. An account homed elsewhere is asked about at
//   most hourly. The owners homed elsewhere are visited in account id
//   order from a rotating cursor, REMOTE_ACCOUNT_CHECKS_PER_SWEEP checks a
//   minute, so every one is reached in turn: with N such owners on this
//   bay, a deletion is noticed within max(1 h, N / 50 minutes) (3000
//   owners: an hour; 6000: two), plus a minute.

import getLogger from "@cocalc/backend/logger";
import getPool, { type PoolClient } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { isMultiBayCluster } from "@cocalc/server/cluster-config";
import { COMPUTE_VM_V2_SQL, COMPUTE_VOLUME_V2_SQL } from "../contract";
import { shredCloudVolumes } from "./deletion";

const logger = getLogger("server:compute:cloud-home:account-sweep");

type Queryable = Pick<PoolClient, "query">;

/** Account deletion: every live managed VM of the account on this bay is
 * marked for deletion (desired_state 'deleted', state 'deleting'), with a
 * 'delete' event and 'delete' work queued, all on `db` (pass the client of
 * the deletion's transaction). A cloud /home VM's /home is deleted
 * (cloud_home_on_delete 'delete'), overriding an earlier choice: the
 * account's volumes are all shredded anyway. (Its compute volumes:
 * requestAccountVolumeDeletion, in the same transaction.) Returns the VMs
 * marked now. */
export async function requestAccountVmDeletion(
  db: Queryable,
  opts: { account_id: string; actor_account_id: string | null },
): Promise<string[]> {
  const bay = getConfiguredBayId();
  // an explicit deletion (the account's): never turned back into a stop,
  // also for a VM the system had marked for deletion before stop-first
  await db.query(
    `UPDATE compute_vms
        SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb), '{delete_requested_by}',
                               '"account-delete"'::jsonb),
            updated_at=NOW()
      WHERE owner_account_id=$1 AND owning_bay_id=$2 AND deleted_at IS NULL`,
    [opts.account_id, bay],
  );
  await db.query(
    `UPDATE compute_vms
        SET metadata=jsonb_set(metadata, '{cloud_home_on_delete}',
                               '"delete"'::jsonb),
            updated_at=NOW()
      WHERE owner_account_id=$1 AND owning_bay_id=$2 AND deleted_at IS NULL
        AND metadata->>'cloud_home'='true'
        AND metadata->>'cloud_home_on_delete' IS DISTINCT FROM 'delete'`,
    [opts.account_id, bay],
  );
  const { rows } = await db.query<{ id: string }>(
    `WITH target AS (
       SELECT id, state FROM compute_vms
        WHERE owner_account_id=$1 AND owning_bay_id=$2 AND deleted_at IS NULL
          AND desired_state <> 'deleted' AND ${COMPUTE_VM_V2_SQL}
        FOR UPDATE),
     marked AS (
       UPDATE compute_vms vm
          SET desired_state='deleted', state='deleting', updated_at=NOW()
         FROM target t
        WHERE vm.id=t.id
        RETURNING vm.id, vm.owner_account_id, vm.project_id,
                  t.state AS old_state,
                  (vm.metadata->>'cloud_home' = 'true') AS cloud_home),
     events AS (
       INSERT INTO compute_resource_events (
         id, resource_kind, resource_id, owner_account_id, project_id,
         actor_account_id, actor_kind, action, idempotency_key, old_state,
         new_state, status, details, created_at)
       SELECT gen_random_uuid(), 'vm', m.id, m.owner_account_id, m.project_id,
              $3, $4, 'delete', $5, m.old_state, 'deleting', 'requested',
              CASE WHEN m.cloud_home
                   THEN jsonb_build_object('reason', 'account-delete',
                                           'cloud_home', 'delete')
                   ELSE jsonb_build_object('reason', 'account-delete') END,
              NOW()
         FROM marked m
       RETURNING 1),
     work AS (
       INSERT INTO compute_resource_work (
         id, resource_kind, resource_id, action, idempotency_key, payload,
         state, attempt, created_at, updated_at)
       SELECT gen_random_uuid(), 'vm', m.id, 'delete', $5, '{}'::jsonb,
              'queued', 0, NOW(), NOW()
         FROM marked m
        WHERE NOT EXISTS (
          SELECT 1 FROM compute_resource_work w
           WHERE w.resource_id=m.id AND w.action='delete'
             AND w.state IN ('queued', 'in_progress'))
       RETURNING 1)
     -- (a data-modifying CTE runs whether or not it is referenced)
     SELECT id FROM marked`,
    [
      opts.account_id,
      bay,
      opts.actor_account_id,
      opts.actor_account_id ? "human" : "system",
      `account-delete:${opts.account_id}`,
    ],
  );
  return rows.map(({ id }) => id);
}

/** Account deletion also deletes the account's compute volumes on this bay
 * (detached, attached and course ones): each is marked for deletion
 * (desired_state 'deleted', with the explicit deletion marker
 * delete_requested_by 'account-delete', so it is never reverted as a
 * deletion the system decided), with a 'delete' event and 'delete_volume'
 * work, on `db` (the deletion's transaction). An attached one is deleted
 * once its VM (deleted with the account) has released it. Returns the
 * volumes marked now. */
export async function requestAccountVolumeDeletion(
  db: Queryable,
  opts: { account_id: string; actor_account_id: string | null },
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH target AS (
       SELECT id, state FROM compute_volumes
        WHERE owner_account_id=$1 AND owning_bay_id=$2 AND deleted_at IS NULL
          -- (already explicitly being deleted: not marked or queued again;
          --  one the system meant to delete before stop-first, without the
          --  marker, is marked now, so it is never reverted)
          AND (desired_state <> 'deleted'
               OR NOT (COALESCE(metadata,'{}'::jsonb) ? 'delete_requested_by'))
          -- managed (v2) volumes only: the worker handles no other
          -- (legacy ones are counted, not touched: legacyComputeVolumesOfDeletedAccounts)
          AND ${COMPUTE_VOLUME_V2_SQL}
        FOR UPDATE),
     marked AS (
       UPDATE compute_volumes v
          SET desired_state='deleted', state='deleting',
              metadata=jsonb_set(COALESCE(v.metadata,'{}'::jsonb), '{delete_requested_by}',
                COALESCE(v.metadata->'delete_requested_by', '"account-delete"'::jsonb)),
              updated_at=NOW()
         FROM target t
        WHERE v.id=t.id
        RETURNING v.id, v.owner_account_id, t.state AS old_state),
     events AS (
       INSERT INTO compute_resource_events (
         id, resource_kind, resource_id, owner_account_id, project_id,
         actor_account_id, actor_kind, action, idempotency_key, old_state,
         new_state, status, details, created_at)
       SELECT gen_random_uuid(), 'volume', m.id, m.owner_account_id, NULL,
              $3, $4, 'delete', $5, m.old_state, 'deleting', 'requested',
              jsonb_build_object('reason', 'account-delete'), NOW()
         FROM marked m
        WHERE NOT EXISTS (
          SELECT 1 FROM compute_resource_events e
           WHERE e.resource_kind='volume' AND e.resource_id=m.id
             AND e.action='delete' AND e.idempotency_key=$5)
       RETURNING 1),
     work AS (
       INSERT INTO compute_resource_work (
         id, resource_kind, resource_id, action, idempotency_key, payload,
         state, attempt, created_at, updated_at)
       SELECT gen_random_uuid(), 'volume', m.id, 'delete_volume', $5, '{}'::jsonb,
              'queued', 0, NOW(), NOW()
         FROM marked m
        WHERE NOT EXISTS (
          SELECT 1 FROM compute_resource_work w
           WHERE w.resource_id=m.id AND w.action='delete_volume'
             AND w.state IN ('queued', 'in_progress'))
       RETURNING 1)
     SELECT id FROM marked`,
    [
      opts.account_id,
      getConfiguredBayId(),
      opts.actor_account_id,
      opts.actor_account_id ? "human" : "system",
      `account-delete:${opts.account_id}`,
    ],
  );
  return rows.map(({ id }) => id);
}

/** In one transaction: mark the account's live VMs on this bay for
 * deletion and shred its volumes (actor: system). */
async function deleteComputeOfDeletedAccount(
  account_id: string,
  withComputeVolumes: boolean,
): Promise<{ volumes: number; vms: number; computeVolumes: number }> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // VMs first (row locks), then the shred: as in accounts/delete.ts
    const vms = await requestAccountVmDeletion(client, {
      account_id,
      actor_account_id: null,
    });
    const computeVolumes = withComputeVolumes
      ? await requestAccountVolumeDeletion(client, {
          account_id,
          actor_account_id: null,
        })
      : [];
    const shredded = await shredCloudVolumes(client, {
      selector: { owner_account_id: account_id },
      reason: "account-delete",
      actor_account_id: null,
      actor_kind: "system",
      idempotency_key: `account-delete:${account_id}`,
    });
    await client.query("COMMIT");
    return {
      volumes: shredded.length,
      vms: vms.length,
      computeVolumes: computeVolumes.length,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** One bay's answer about an account (account facts). */
export type AccountDeletionState = {
  deleted: boolean;
  home_bay_id: string | null;
  /** when the account was deleted, if known */
  deleted_at?: string | null;
};

/** The earliest possible cutoff: when account deletion started deleting
 * the account's compute volumes. */
export const ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE = new Date(
  "2026-12-19T00:00:00Z",
);

/** Where this bay's database records when this code first ran here. */
export const COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING =
  "compute_volume_account_sweep_first_run";

let cutoffCache: Date | undefined;

export function resetComputeVolumeSweepCutoffForTests(): void {
  cutoffCache = undefined;
}

/** Accounts deleted at or after the cutoff have their compute volumes
 * deleted by the sweep too, on every bay, without the site setting (since
 * then, account deletion deletes them: on its own bay in its transaction,
 * on other bays by their sweep). Accounts deleted before it (the backlog)
 * only with the setting compute_vm_sweep_deleted_account_volumes. The
 * cutoff is the later of the constant and the first time this code ran on
 * this bay (stored once in its database), so a deployment that upgrades
 * later never sweeps its interim deletions without its operator's choice. */
export async function computeVolumeSweepCutoff(): Promise<Date> {
  if (cutoffCache) return cutoffCache;
  await getPool().query(
    `INSERT INTO server_settings (name, value) VALUES ($1, $2)
     ON CONFLICT (name) DO NOTHING`,
    [COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING, new Date().toISOString()],
  );
  const { rows } = await getPool().query<{ value: string }>(
    "SELECT value FROM server_settings WHERE name=$1",
    [COMPUTE_VOLUME_SWEEP_FIRST_RUN_SETTING],
  );
  const firstRun = Date.parse(rows[0]?.value ?? "");
  if (!Number.isFinite(firstRun)) {
    // (never sweeps more than the backlog would; no cache: retried)
    return new Date(8.64e15);
  }
  cutoffCache = new Date(
    Math.max(
      firstRun,
      ACCOUNT_DELETION_DELETES_COMPUTE_VOLUMES_SINCE.valueOf(),
    ),
  );
  return cutoffCache;
}

function deletedSinceCutoff(
  deleted_at: Date | string | null | undefined,
  cutoff: Date,
) {
  return (
    deleted_at != null && new Date(deleted_at).valueOf() >= cutoff.valueOf()
  );
}

export interface DeletedAccountSweepDeps {
  /** ask `bay_id` what its accounts row says */
  askBay: (bay_id: string, account_id: string) => Promise<AccountDeletionState>;
  /** the cluster directory's home bay for the account (null: unknown, e.g.
   * deleted: a deletion removes the entry) */
  directoryHome: (account_id: string) => Promise<string | null>;
  /** every bay of the cluster */
  bays: () => Promise<string[]>;
}

const defaultDeps: DeletedAccountSweepDeps = {
  askBay: async (bay_id, account_id) => {
    const { createInterBayAccountFactsClient } =
      await import("@cocalc/conat/inter-bay/account-facts");
    const { getInterBayFabricClient } =
      await import("@cocalc/server/inter-bay/fabric");
    return await createInterBayAccountFactsClient({
      client: getInterBayFabricClient(),
      bay_id,
    }).accountDeletionState({ account_id });
  },
  directoryHome: async (account_id) => {
    const { getClusterAccountById } =
      await import("@cocalc/server/inter-bay/accounts");
    const entry = await getClusterAccountById(account_id);
    return entry?.account_id
      ? `${entry.home_bay_id ?? ""}`.trim() || null
      : null;
  },
  bays: async () => {
    const { listClusterBayRegistry } =
      await import("@cocalc/server/bay-registry");
    return (await listClusterBayRegistry()).map((b) => b.bay_id);
  },
};

/** an account homed elsewhere is asked about at most this often */
export const REMOTE_ACCOUNT_RECHECK_MS = 60 * 60_000;
/** after a failed check */
export const REMOTE_ACCOUNT_RETRY_MS = 15 * 60_000;
/** remote checks per sweep (the sweep runs every minute) */
export const REMOTE_ACCOUNT_CHECKS_PER_SWEEP = 50;
/** how many rehomes a check follows */
const MAX_HOPS = 4;
/** at most this many bays are asked about an account the directory lacks
 * (in pages of BAY_PAGE, concurrently within a page) */
const MAX_BAYS = 256;
const BAY_PAGE = 8;
/** owners homed elsewhere read per page of the rotating cursor */
export const REMOTE_ACCOUNT_PAGE = 500;
/** owners examined per sweep at most (most are not due yet) */
const MAX_EXAMINED_PER_SWEEP = 20_000;
/** account_id -> when it may be asked about again */
const nextRemoteCheck = new Map<string, number>();
/** the last owner (homed elsewhere) examined: the next sweep goes on after
 * it, and wraps around at the end */
let remoteCursor = "";

export function resetDeletedAccountSweepForTests(): void {
  nextRemoteCheck.clear();
  remoteCursor = "";
}

/** Live compute volumes on this bay (the owner-list part for them). */
const LIVE_COMPUTE_VOLUMES_SQL = `SELECT owner_account_id FROM compute_volumes
              WHERE owning_bay_id=$1 AND deleted_at IS NULL
                AND desired_state <> 'deleted' AND owner_account_id IS NOT NULL
                AND ${COMPUTE_VOLUME_V2_SQL}`;

/** The owners the sweep looks at (with their compute volumes, or not). */
const ownersSql = (
  computeVolumes: boolean,
) => `(SELECT owner_account_id FROM compute_cloud_volumes
              WHERE state <> 'deleting' AND owner_account_id IS NOT NULL
             UNION
             SELECT owner_account_id FROM compute_vms
              WHERE owning_bay_id=$1 AND deleted_at IS NULL
                AND desired_state <> 'deleted' AND owner_account_id IS NOT NULL
                AND ${COMPUTE_VM_V2_SQL}
             ${computeVolumes ? `UNION ${LIVE_COMPUTE_VOLUMES_SQL}` : ""})`;

/** Owners of a live VM, compute volume or a not yet deleted cloud volume on this bay whose
 * accounts row here says deleted, and for whom this bay is authoritative:
 * in a multibay cluster, only rows whose home is this bay (or names none).
 * A row here naming another bay as home is never taken on its own word,
 * deleted or not: it goes through the remote check (remoteOwnersAfter),
 * which asks that account's home bay, since the shred can't be undone. */
async function locallyDeletedOwners(
  backlogVolumes: boolean,
  cutoff: Date,
): Promise<{ account_id: string; deleted_at: Date | null }[]> {
  // (an owner with only compute volumes counts only if their deletion is
  //  to be done: deleted since the cutoff, or the backlog is enabled)
  const { rows } = await getPool().query<{
    account_id: string;
    deleted_at: Date | null;
  }>(
    `SELECT o.owner_account_id AS account_id, a.deleted_at
       FROM (${ownersSql(false)}
             UNION
             SELECT cv.owner_account_id FROM (${LIVE_COMPUTE_VOLUMES_SQL}) cv
               JOIN accounts av ON av.account_id=cv.owner_account_id
              WHERE $3::boolean OR av.deleted_at >= $4::timestamptz) o
       JOIN accounts a ON a.account_id=o.owner_account_id
      WHERE a.deleted IS TRUE
        AND ($2::boolean IS NOT TRUE
             OR COALESCE(NULLIF(BTRIM(a.home_bay_id), ''), $1) = $1)
      ORDER BY 1 LIMIT 1000`,
    [getConfiguredBayId(), isMultiBayCluster(), backlogVolumes, cutoff],
  );
  return rows;
}

/** (multibay) The next page of owners homed elsewhere or without a row
 * here, in account id order after `after`, with the home bay the row
 * names. A row here that says deleted is included too: its home bay
 * decides. */
async function remoteOwnersAfter(
  after: string,
  limit: number,
): Promise<{ account_id: string; home_bay_id: string | null }[]> {
  if (!isMultiBayCluster()) return [];
  const bay = getConfiguredBayId();
  const { rows } = await getPool().query<{
    account_id: string;
    has_row: boolean;
    home_bay_id: string | null;
  }>(
    `SELECT o.owner_account_id AS account_id,
            (a.account_id IS NOT NULL) AS has_row,
            NULLIF(BTRIM(a.home_bay_id), '') AS home_bay_id
       FROM ${ownersSql(true)} o
       LEFT JOIN accounts a ON a.account_id=o.owner_account_id
      WHERE (a.account_id IS NULL
             OR COALESCE(NULLIF(BTRIM(a.home_bay_id), ''), $1) <> $1)
        AND o.owner_account_id::text COLLATE "C" > $2
      ORDER BY o.owner_account_id::text COLLATE "C"
      LIMIT $3`,
    [bay, after, limit],
  );
  return rows.map((r) => ({
    account_id: r.account_id,
    home_bay_id: r.has_row ? r.home_bay_id : null,
  }));
}

/** The owners homed elsewhere to check now: from the cursor on, in account
 * id order, skipping those not due, wrapping around at the end at most once
 * (back to where it started). The cursor moves past every owner examined,
 * so each is reached in turn whatever the order of the due times. */
async function nextRemoteOwners(
  checksPerSweep: number,
  pageSize: number,
  now: number,
): Promise<{ account_id: string; home_bay_id: string | null }[]> {
  const start = remoteCursor;
  const picked: { account_id: string; home_bay_id: string | null }[] = [];
  let cursor = start;
  let wrapped = false;
  let examined = 0;
  outer: while (
    picked.length < checksPerSweep &&
    examined < MAX_EXAMINED_PER_SWEEP
  ) {
    const page = await remoteOwnersAfter(cursor, pageSize);
    for (const owner of page) {
      // past the start again: every owner was examined once
      if (wrapped && owner.account_id > start) break outer;
      examined += 1;
      cursor = owner.account_id;
      if ((nextRemoteCheck.get(owner.account_id) ?? 0) > now) continue;
      picked.push(owner);
      if (picked.length >= checksPerSweep) break outer;
    }
    if (page.length < pageSize) {
      // the end of the list: from the beginning, once (if not there yet)
      cursor = "";
      if (wrapped || start === "") break;
      wrapped = true;
    }
  }
  remoteCursor = cursor;
  return picked;
}

/** Whether an account homed elsewhere is deleted. Only the account's
 * authoritative home bay can say so: a bay whose own row names itself as
 * the home (an answer's home_bay_id is the bay's own row, or the bay itself
 * when the row names none) and says deleted=true (set only by the deletion,
 * on the home bay, and never cleared). A deleted=true from a bay whose row
 * names another home is not believed; that home is asked instead.
 * - The directory knows the account: its home bay is asked, following
 *   home_bay_id across rehomes.
 * - It doesn't (a deletion removes the entry; there is no tombstone): the
 *   chain from the home this bay's row names, then, if that ends nowhere,
 *   every bay: deleted only if exactly one bay claims to be the home and
 *   says deleted.
 * Returns false when the home says the account is live, or no bay claims
 * it; throws (retried after REMOTE_ACCOUNT_RETRY_MS, nothing shredded) on
 * any failure, malformed answer, a chain that ends without a home, or
 * contradictory claims. */
async function remoteAccountDeleted(
  account_id: string,
  localHome: string | null,
  deps: DeletedAccountSweepDeps,
): Promise<AccountDeletionState | null> {
  const here = getConfiguredBayId();
  const asked = new Set<string>([here]);
  const answers = new Map<string, AccountDeletionState>();
  const ask = async (bay: string): Promise<AccountDeletionState> => {
    asked.add(bay);
    const state = await deps.askBay(bay, account_id);
    if (
      (state?.deleted !== true && state?.deleted !== false) ||
      (state.home_bay_id != null && typeof state.home_bay_id !== "string")
    ) {
      throw Error("invalid account state answer");
    }
    answers.set(bay, state);
    return state;
  };
  /** the home's answer at the end of the rehome chain from `start`:
   * "none" if the chain ends at a bay without a row, or loops */
  const follow = async (
    start: string | null,
  ): Promise<AccountDeletionState | "none"> => {
    let bay = start;
    for (let hop = 0; hop < MAX_HOPS && bay && !asked.has(bay); hop++) {
      const state = await ask(bay);
      const home = `${state.home_bay_id ?? ""}`.trim() || null;
      if (home == null) return "none";
      if (home === bay) return state;
      bay = home;
    }
    return "none";
  };
  const directory = await deps.directoryHome(account_id);
  if (directory) {
    const answer = await follow(directory);
    if (answer === "none") {
      throw Error("the directory's home bay chain ended without a home");
    }
    return answer.deleted ? answer : null;
  }
  const fromLocal = await follow(localHome);
  if (fromLocal !== "none") return fromLocal.deleted ? fromLocal : null;
  // every bay, in pages: a claim may be on any of them
  const all = [...new Set(await deps.bays())].filter((b) => !asked.has(b));
  if (all.length > MAX_BAYS) {
    throw Error(`more than ${MAX_BAYS} bays to ask; not deciding`);
  }
  for (let i = 0; i < all.length; i += BAY_PAGE) {
    await Promise.all(all.slice(i, i + BAY_PAGE).map((bay) => ask(bay)));
  }
  const claims = [...answers].filter(
    ([bay, state]) => `${state.home_bay_id ?? ""}`.trim() === bay,
  );
  if (claims.length > 1) {
    throw Error("more than one bay claims to be the account's home");
  }
  return claims.length === 1 && claims[0][1].deleted === true
    ? claims[0][1]
    : null;
}

/** Whether the sweep also deletes the compute volumes of deleted accounts
 * deleted before the cutoff (computeVolumeSweepCutoff: the
 * backlog): the site setting compute_vm_sweep_deleted_account_volumes,
 * default off; until then it only counts them
 * (countKeptComputeVolumesOfDeletedAccounts). Accounts deleted since are
 * always done, on every bay. */
async function sweepDeletesComputeVolumes(): Promise<boolean> {
  try {
    const { getServerSettings } =
      await import("@cocalc/database/settings/server-settings");
    const settings = (await getServerSettings()) as Record<string, unknown>;
    const value = settings.compute_vm_sweep_deleted_account_volumes;
    return value === true || `${value ?? ""}`.trim().toLowerCase() === "yes";
  } catch (err) {
    logger.warn("site settings unavailable: the sweep keeps compute volumes", {
      err: `${(err as Error)?.message ?? err}`,
    });
    return false;
  }
}

/** Live managed (v2) compute volumes on this bay whose owner's accounts
 * row here says deleted (what the sweep would delete with the setting on).
 * A count only; accounts homed on other bays aren't asked for this. */
export async function countKeptComputeVolumesOfDeletedAccounts(): Promise<number> {
  return await countDeletedAccountsVolumes(true);
}

/** Live compute volumes on this bay that are not managed (v2) volumes,
 * of deleted accounts: never touched by account deletion or the sweep (the
 * worker handles no such volume); counted only, for a separate decision. */
export async function countLegacyComputeVolumesOfDeletedAccounts(): Promise<number> {
  return await countDeletedAccountsVolumes(false);
}

async function countDeletedAccountsVolumes(v2: boolean): Promise<number> {
  // (managed: only the backlog, accounts deleted before the cutoff; the
  //  others are deleted by the sweep anyway)
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM (SELECT owner_account_id FROM compute_volumes
              WHERE owning_bay_id=$1 AND deleted_at IS NULL
                AND desired_state <> 'deleted'
                AND (${COMPUTE_VOLUME_V2_SQL}) IS ${v2 ? "" : "NOT"} TRUE) v
       JOIN accounts a ON a.account_id=v.owner_account_id
      WHERE a.deleted IS TRUE
        ${v2 ? "AND (a.deleted_at IS NULL OR a.deleted_at < $2::timestamptz)" : ""}`,
    v2
      ? [getConfiguredBayId(), await computeVolumeSweepCutoff()]
      : [getConfiguredBayId()],
  );
  return rows[0]?.n ?? 0;
}

/** The worker's periodic sweep (see the top of this file). Returns the
 * accounts whose resources it deleted. */
export async function sweepDeletedAccountCompute(
  deps: DeletedAccountSweepDeps = defaultDeps,
  {
    checksPerSweep = REMOTE_ACCOUNT_CHECKS_PER_SWEEP,
    pageSize = REMOTE_ACCOUNT_PAGE,
    now = Date.now(),
    computeVolumes,
  }: {
    checksPerSweep?: number;
    pageSize?: number;
    now?: number;
    /** delete deleted accounts' compute volumes too (default: the site
     * setting) */
    computeVolumes?: boolean;
  } = {},
): Promise<string[]> {
  const withComputeVolumes =
    computeVolumes ?? (await sweepDeletesComputeVolumes());
  {
    const kept = withComputeVolumes
      ? 0
      : await countKeptComputeVolumesOfDeletedAccounts();
    const legacy = await countLegacyComputeVolumesOfDeletedAccounts();
    if (kept || legacy) {
      logger.info("compute volumes of deleted accounts kept", {
        // (numbers only; estimates from this bay's own account rows, so
        // they can't bound the backlog of accounts homed elsewhere)
        // managed volumes kept while the site setting is off, and legacy
        // (non-v2) volumes, never touched here
        managed: kept,
        legacy,
      });
    }
  }
  const cutoff = await computeVolumeSweepCutoff();
  const deleted = await locallyDeletedOwners(withComputeVolumes, cutoff);
  // what is due anyway needn't be remembered (bounded memory)
  for (const [account_id, at] of nextRemoteCheck) {
    if (at <= now) nextRemoteCheck.delete(account_id);
  }
  // (owners with compute volumes are always checked: an account deleted
  //  since the cutoff has them deleted here too)
  const remote = await nextRemoteOwners(checksPerSweep, pageSize, now);
  for (const { account_id, home_bay_id } of remote) {
    try {
      const state = await remoteAccountDeleted(account_id, home_bay_id, deps);
      if (state) {
        deleted.push({
          account_id,
          deleted_at: state.deleted_at ? new Date(state.deleted_at) : null,
        });
        nextRemoteCheck.delete(account_id);
      } else {
        nextRemoteCheck.set(account_id, now + REMOTE_ACCOUNT_RECHECK_MS);
      }
    } catch (err) {
      nextRemoteCheck.set(account_id, now + REMOTE_ACCOUNT_RETRY_MS);
      logger.warn("could not check whether an account is deleted", {
        account_id,
        err: `${(err as Error)?.message ?? err}`,
      });
    }
  }
  const done: string[] = [];
  for (const { account_id, deleted_at } of deleted) {
    try {
      // its compute volumes: deleted since the cutoff, or the backlog is on
      const { volumes, vms, computeVolumes } =
        await deleteComputeOfDeletedAccount(
          account_id,
          withComputeVolumes || deletedSinceCutoff(deleted_at, cutoff),
        );
      if (volumes || vms || computeVolumes) {
        logger.info("deleted account's compute resources on this bay deleted", {
          account_id,
          volumes,
          vms,
          computeVolumes,
        });
        done.push(account_id);
      }
    } catch (err) {
      logger.warn("could not delete a deleted account's compute resources", {
        account_id,
        err: `${(err as Error)?.message ?? err}`,
      });
    }
  }
  return done;
}
