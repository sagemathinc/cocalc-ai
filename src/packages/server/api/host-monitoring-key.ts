/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A read-only, expiring API key for host monitoring.

A key of this class has one capability (hosts:read-admin-view) and nothing
else. It is accepted only by the HTTP hub route, for one method
(hosts.listHosts with exactly {admin_view: true}), and is refused wherever
else an API key is resolved (getAccountWithApiKey). Its reply is a fixed
five-field row per host, built field by field, from every bay or not at all.

It belongs to the admin who minted it, and works only while that account is
an admin. Minted by an admin with fresh auth, with an expiry of at most 90
days; revoked by its owner (a key delete) or by any admin (fresh auth).
Mint and revoke are written to central_log.
*/

import getPool from "@cocalc/database/pool";
import centralLog from "@cocalc/database/postgres/central-log";
import isAdmin from "@cocalc/server/accounts/is-admin";
import { listHostsFromAllBays } from "@cocalc/server/conat/api/hosts";
import { HOST_MONITORING_API_KEY_CAPABILITY } from "@cocalc/util/api-key-scope";
import { hostDisplayStatus } from "@cocalc/util/host-display-status";
import { isValidUUID } from "@cocalc/util/misc";
import type { ApiKeyPrincipal } from "./api-key-scope";
import { isHostMonitoringApiKeyPrincipal } from "./api-key-scope";
import { recordApiKeyAuditEventSoon } from "./api-key-audit";
import getLogger from "@cocalc/backend/logger";

const logger = getLogger("server:api:host-monitoring-key");

export const HOST_MONITORING_RPC = "hosts.listHosts";
export const HOST_MONITORING_MAX_EXPIRE_MS = 90 * 24 * 60 * 60 * 1000;
export const HOST_MONITORING_MIN_INTERVAL_MS = 30_000;

/** The text of every refused API key on the HTTP hub route (unknown, expired,
 * revoked, or a monitoring key whose owner is no longer an admin): the same
 * for all, so the answer doesn't say which. */
export const API_KEY_REJECTED_TEXT =
  "must be signed in and MUST provide an api key (cookies are not allowed)";
export const API_KEY_REJECTED_CODE = "api_key_rejected";

export function apiKeyRejectedError(): Error {
  return Object.assign(new Error(API_KEY_REJECTED_TEXT), {
    code: API_KEY_REJECTED_CODE,
  });
}

/** The one row shape a monitoring key gets. */
export interface MonitoringHostRow {
  id: string;
  name: string;
  status: string;
  funding_mode: string | null;
  bay_id: string | null;
}

export const MONITORING_HOST_FIELDS: readonly (keyof MonitoringHostRow)[] = [
  "id",
  "name",
  "status",
  "funding_mode",
  "bay_id",
];

function malformed(): Error {
  return Object.assign(new Error("malformed host row"), {
    code: "host_inventory_malformed",
  });
}

function optionalString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw malformed();
  return value;
}

/** A NEW object with exactly the monitoring fields, built field by field
 * (never a copy of the row with fields removed): a field added to hosts later
 * stays out. A row of the wrong shape fails the call; the error never echoes
 * row data. */
export function toMonitoringHostRow(row: unknown): MonitoringHostRow {
  if (row == null || typeof row !== "object" || Array.isArray(row)) {
    throw malformed();
  }
  const r = row as Record<string, unknown>;
  if (typeof r.id !== "string" || !isValidUUID(r.id)) throw malformed();
  if (typeof r.name !== "string") throw malformed();
  const status = hostDisplayStatus({
    status: optionalString(r.status),
    provider_instance_id: optionalString(r.provider_instance_id),
  });
  return {
    id: r.id,
    name: r.name,
    status,
    funding_mode: optionalString(r.funding_mode),
    bay_id: optionalString(r.bay_id),
  };
}

/** Exactly [{admin_view: true}]: no other option (no deleted hosts, no
 * catalog, no route health, nothing trusted). */
export function isMonitoringListArgs(args: unknown): boolean {
  if (!Array.isArray(args) || args.length !== 1) return false;
  const opts = args[0];
  if (opts == null || typeof opts !== "object" || Array.isArray(opts)) {
    return false;
  }
  const keys = Object.keys(opts);
  return (
    keys.length === 1 &&
    keys[0] === "admin_view" &&
    (opts as any).admin_view === true
  );
}

// (per key id, on this bay: one call per interval; a read, so a per-bay
//  count is enough)
const lastCall = new Map<string, number>();

export function resetHostMonitoringRateLimitForTests(): void {
  lastCall.clear();
}

function takeRateLimit(key_id: string, now = Date.now()): boolean {
  const last = lastCall.get(key_id);
  if (last != null && now - last < HOST_MONITORING_MIN_INTERVAL_MS) {
    return false;
  }
  lastCall.set(key_id, now);
  if (lastCall.size > 10_000) {
    for (const [k, t] of lastCall) {
      if (now - t >= HOST_MONITORING_MIN_INTERVAL_MS) lastCall.delete(k);
    }
  }
  return true;
}

function deny(principal: ApiKeyPrincipal, name: string, code: string) {
  recordApiKeyAuditEventSoon({
    event: "api_key_denied",
    value: {
      account_id: principal.account_id,
      api_key_id: principal.api_key_id,
      key_id: principal.key_id,
      source: "http-conat-hub",
      rpc: name,
      reason: "host monitoring key",
      code,
    },
  });
}

/** The HTTP hub route's only branch for a monitoring key: the one method
 * with the one argument shape, else refused (it never reaches any other
 * allowlist). */
export async function callHubWithHostMonitoringKey({
  principal,
  name,
  args,
}: {
  principal: ApiKeyPrincipal;
  name: string;
  args?: unknown;
}): Promise<MonitoringHostRow[]> {
  if (!isHostMonitoringApiKeyPrincipal(principal)) {
    throw apiKeyRejectedError();
  }
  if (name !== HOST_MONITORING_RPC || !isMonitoringListArgs(args)) {
    deny(principal, name, "api_key_rpc_denied");
    throw Object.assign(
      new Error(`API keys are not allowed to call hub RPC '${name}'`),
      { code: "api_key_rpc_denied", rpc: name },
    );
  }
  if (!takeRateLimit(principal.key_id)) {
    deny(principal, name, "api_key_rate_limited");
    throw Object.assign(
      new Error(
        `rate limited: at most one call per ${HOST_MONITORING_MIN_INTERVAL_MS / 1000} s per key`,
      ),
      { code: "api_key_rate_limited" },
    );
  }
  // (admin on every call, at this bay; the other bays trust it)
  if (!(await isAdmin(principal.account_id))) {
    deny(principal, name, API_KEY_REJECTED_CODE);
    throw apiKeyRejectedError();
  }
  let hosts: unknown[];
  try {
    hosts = await listHostsFromAllBays({
      account_id: principal.account_id,
      admin_view: true,
    });
  } catch (err) {
    // (only fixed texts leave: a missing bay is said as such; anything else,
    //  here or on another bay, is a failed read, its details only logged)
    if ((err as any)?.code === "host_inventory_incomplete") {
      throw Object.assign(
        new Error("the host inventory is incomplete: a bay didn't answer"),
        { code: "host_inventory_incomplete" },
      );
    }
    logger.warn("host monitoring: listing hosts failed", { err: `${err}` });
    throw Object.assign(new Error("the host inventory couldn't be read"), {
      code: "host_inventory_failed",
    });
  }
  return hosts.map(toMonitoringHostRow);
}

// ---------- mint, revoke, list (admin) ----------

export interface HostMonitoringKeyInfo {
  id: number;
  key_id: string;
  owner_account_id: string;
  name: string;
  created: Date | null;
  expire: Date | null;
  last_used: Date | null;
}

async function writeCentralLog(event: string, value: object): Promise<void> {
  // (a mint or revoke without its audit row fails: the row is the evidence)
  await centralLog({ event, value });
}

export async function mintHostMonitoringApiKey({
  actor_account_id,
  name,
  expire,
}: {
  actor_account_id: string;
  name: string;
  expire: Date;
}): Promise<{
  id: number;
  key_id: string;
  secret: string;
  expire: Date;
}> {
  if (!(await isAdmin(actor_account_id))) {
    throw Error("only an admin can mint a host monitoring key");
  }
  const when = new Date(expire);
  const ms = when.valueOf() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0 || ms > HOST_MONITORING_MAX_EXPIRE_MS) {
    throw Error("a host monitoring key must expire within 90 days");
  }
  const label = `${name ?? ""}`.trim();
  if (!label || label.length > 200) {
    throw Error("a host monitoring key needs a name (at most 200 characters)");
  }
  const { createApiKey, deleteApiKey } = await import("./manage");
  const key = await createApiKey({
    account_id: actor_account_id,
    name: label,
    expire: when,
    scope: {
      version: 1,
      account: [HOST_MONITORING_API_KEY_CAPABILITY],
      projects: [],
    },
    hostMonitoring: true,
  });
  if (!key.secret || !key.key_id || key.expire == null) {
    throw Error("minting the host monitoring key failed");
  }
  try {
    // (the minted row is the evidence: no key without it)
    await writeCentralLog("api_key_monitoring_minted", {
      actor_account_id,
      api_key_id: key.id,
      key_id: key.key_id,
      expire: new Date(key.expire).toISOString(),
    });
  } catch (err) {
    // its secret is never returned, so remove the key rather than leave an
    // orphan
    await deleteApiKey({
      account_id: actor_account_id,
      id: key.id,
      actor_account_id,
      reason: "mint_not_recorded",
    }).catch(() => {});
    throw err;
  }
  return {
    id: key.id,
    key_id: key.key_id,
    secret: key.secret,
    // (the server's value, which the caller records beside the secret)
    expire: new Date(key.expire),
  };
}

const MONITORING_KEYS_SQL = `SELECT id, key_id, account_id, name, created, expire, last_active
   FROM api_keys
  WHERE scope->'account' ? $1 OR $1 = ANY(capabilities)
  ORDER BY created DESC`;

/** Every host monitoring key on this bay (keys live on their owner's home
 * bay). Never the secret or its hash. */
export async function listHostMonitoringApiKeys({
  actor_account_id,
}: {
  actor_account_id: string;
}): Promise<HostMonitoringKeyInfo[]> {
  if (!(await isAdmin(actor_account_id))) {
    throw Error("only an admin can list host monitoring keys");
  }
  const { rows } = await getPool().query(MONITORING_KEYS_SQL, [
    HOST_MONITORING_API_KEY_CAPABILITY,
  ]);
  const { getClusterAccountApiKeyByKeyId } =
    await import("@cocalc/server/inter-bay/accounts");
  const latest = (...dates: unknown[]): Date | null => {
    const times = dates
      .map((d) => (d == null ? NaN : new Date(d as any).valueOf()))
      .filter((t) => Number.isFinite(t));
    return times.length ? new Date(Math.max(...times)) : null;
  };
  return await Promise.all(
    rows.map(async (row) => {
      // (a use through another bay is recorded in the cluster directory,
      //  not on this row)
      const entry = await getClusterAccountApiKeyByKeyId(row.key_id).catch(
        () => null,
      );
      return {
        id: row.id,
        key_id: row.key_id,
        owner_account_id: row.account_id,
        name: row.name,
        created: row.created ?? null,
        expire: row.expire ?? null,
        last_used: latest(row.last_active, entry?.last_active),
      };
    }),
  );
}

/** An admin revokes any host monitoring key (its owner can also delete it
 * as an ordinary key). */
export async function revokeHostMonitoringApiKey({
  actor_account_id,
  key_id,
}: {
  actor_account_id: string;
  key_id: string;
}): Promise<void> {
  if (!(await isAdmin(actor_account_id))) {
    throw Error("only an admin can revoke a host monitoring key");
  }
  const { rows } = await getPool().query(
    `SELECT id, account_id FROM api_keys
      WHERE key_id=$1 AND (scope->'account' ? $2 OR $2 = ANY(capabilities))`,
    [`${key_id ?? ""}`, HOST_MONITORING_API_KEY_CAPABILITY],
  );
  if (rows.length !== 1) {
    throw Error("no host monitoring key with that id on this server");
  }
  const { deleteApiKey } = await import("./manage");
  // (writes the api_key_monitoring_revoked row, naming this admin)
  await deleteApiKey({
    account_id: rows[0].account_id,
    id: rows[0].id,
    actor_account_id,
    reason: "admin_revoked",
  });
}

/** The owner's account is being deleted: its host monitoring keys go too,
 * each with its api_key_monitoring_revoked row. */
export async function deleteHostMonitoringApiKeysForAccount({
  account_id,
  actor_account_id,
}: {
  account_id: string;
  actor_account_id?: string | null;
}): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT id FROM api_keys
      WHERE account_id=$1 AND (scope->'account' ? $2 OR $2 = ANY(capabilities))`,
    [account_id, HOST_MONITORING_API_KEY_CAPABILITY],
  );
  const { deleteApiKey } = await import("./manage");
  for (const row of rows) {
    await deleteApiKey({
      account_id,
      id: row.id,
      actor_account_id: actor_account_id ?? null,
      reason: "account_deleted",
    });
  }
  return rows.length;
}
