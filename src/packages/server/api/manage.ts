/*
This supports four actions:

- get: get the already created keys associated to an account
- delete: delete a specific key given by an id
- create: create a new api key associated to an account
- edit: edit an existing api key: you can change the name and expiration date

If the user has a password, then it must be provided and be correct. If
they have no password, then the provided one is ignored.
*/

import getPool from "@cocalc/database/pool";
import {
  flushApiKeyDirectoryCleanups,
  recordHostMonitoringKeyEnds,
} from "./monitoring-key-end";
import { randomBytes } from "node:crypto";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { tokenHash, verifyToken } from "@cocalc/backend/auth/password-hash";
import { getLogger } from "@cocalc/backend/logger";
import isValidAccount from "@cocalc/server/accounts/is-valid-account";
import type {
  ApiKey as ApiKeyType,
  Action as ApiKeyAction,
  ApiKeyCapability,
  ApiKeyScope,
} from "@cocalc/util/db-schema/api-keys";
import {
  HOST_MONITORING_API_KEY_CAPABILITY,
  isHostMonitoringApiKeyScope,
  normalizeApiKeyScopeV1,
} from "@cocalc/util/api-key-scope";
import { assertScopeProjectsCollaborator } from "./scope-project-access";
import { withApiKeyIssuance } from "./issuance-sequence";
import {
  ensureAccountSecurityStateReady,
  isAccountBannedCached,
} from "@cocalc/server/accounts/security-state";
import {
  getClusterAccountApiKeyByKeyId,
  getClusterAccountById,
  touchClusterAccountApiKeyDirectoryEntry,
  upsertClusterAccountApiKeyDirectoryEntry,
  deleteClusterAccountApiKeyDirectoryEntry,
} from "@cocalc/server/inter-bay/accounts";
import {
  type ApiKeyPrincipal,
  effectiveApiKeyScope,
  isHostMonitoringApiKeyPrincipal,
  normalizeApiKeyScope,
} from "./api-key-scope";
import { assertAccountTrustedForProductAccess } from "@cocalc/server/accounts/trusted-product-access";
import {
  recordApiKeyAuditEvent,
  recordApiKeyAuditEventSoon,
} from "./api-key-audit";

import { assertSchemaColumns } from "./schema-columns";
const log = getLogger("server:api:manage");

// Global per user limit to avoid abuse/bugs. Nobody should ever hit this.
const MAX_API_KEYS = 100000;
const API_KEY_V2_PREFIX = "sk-cc-v2";
const API_KEY_V2_LEGACY_PREFIXES = new Set(["sk-cocalc-v2"]);
const API_KEY_ID_BYTES = 12;
const API_KEY_SECRET_BYTES = 32;

export async function ensureApiKeysV2Schema(): Promise<void> {
  // Declared in util/db-schema (accounts, api_keys); see schema-columns.ts.
  await Promise.all([
    assertSchemaColumns("accounts", ["api_key_issuance_sequence"]),
    assertSchemaColumns("api_keys", [
      "issuance_sequence",
      "api_search_next_ms",
      "key_id",
      "capabilities",
      "allowed_project_ids",
      "scope",
      "scope_revision",
    ]),
  ]);
}

function randomBase64Url(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

export function createApiKeySecret({ key_id }: { key_id: string }): string {
  return `${API_KEY_V2_PREFIX}.${key_id}.${randomBase64Url(API_KEY_SECRET_BYTES)}`;
}

function parseApiKeyV2(secret: string): { key_id: string } | undefined {
  const parts = `${secret ?? ""}`.split(".");
  if (
    parts.length !== 3 ||
    (parts[0] !== API_KEY_V2_PREFIX &&
      !API_KEY_V2_LEGACY_PREFIXES.has(parts[0]))
  ) {
    return undefined;
  }
  const key_id = parts[1]?.trim();
  const secretPart = parts[2]?.trim();
  if (!key_id || !secretPart) {
    return undefined;
  }
  return { key_id };
}

function truncApiKey(secret: string): string {
  return `${secret.slice(0, 5)}...${secret.slice(-8)}`;
}

export async function syncAccountApiKeyDirectory({
  key_id,
  account_id,
  hash,
  capabilities,
  allowed_project_ids,
  scope,
  scope_revision,
  expire,
  last_active,
}: {
  key_id?: string | null;
  account_id: string;
  hash: string;
  capabilities: ApiKeyCapability[];
  allowed_project_ids: string[];
  scope?: ApiKeyScope | null;
  scope_revision?: number;
  expire?: Date | null;
  last_active?: Date | null;
}): Promise<void> {
  const normalizedKeyId = `${key_id ?? ""}`.trim();
  if (!normalizedKeyId) return;
  const account = await getClusterAccountById(account_id);
  const home_bay_id = `${account?.home_bay_id ?? ""}`.trim();
  if (!home_bay_id) {
    throw new Error(`unable to resolve home bay for account ${account_id}`);
  }
  await upsertClusterAccountApiKeyDirectoryEntry({
    key_id: normalizedKeyId,
    account_id,
    home_bay_id,
    hash,
    capabilities,
    allowed_project_ids,
    scope,
    scope_revision,
    expire: expire == null ? null : new Date(expire).valueOf(),
    last_active: last_active == null ? null : new Date(last_active).valueOf(),
  });
}

interface Options {
  account_id: string;
  action: ApiKeyAction;
  name?: string;
  expire?: Date | null;
  capabilities?: ApiKeyCapability[];
  allowed_project_ids?: string[];
  scope?: ApiKeyScope;
  id?: number;
}

// this does NOT trust its input.
export default async function manageApiKeys({
  account_id,
  action,
  name,
  expire,
  capabilities,
  allowed_project_ids,
  scope,
  id,
}: Options): Promise<undefined | ApiKeyType[]> {
  log.debug("manage", {
    account_id,
    action,
    name,
    expire,
    capabilities,
    allowed_project_ids,
    scope,
    id,
  });
  if (!(await isValidAccount(account_id))) {
    throw Error("account_id is not a valid account");
  }

  return await doManageApiKeys({
    action,
    account_id,
    name,
    expire,
    capabilities,
    allowed_project_ids,
    scope,
    id,
  });
}

// Return all api keys for the given account_id.
// No security checks.
async function getApiKeys(account_id: string): Promise<ApiKeyType[]> {
  log.debug("getApiKeys", account_id);
  const pool = getPool();
  await ensureApiKeysV2Schema();
  const { rows } = await pool.query(
    "SELECT id,key_id,account_id,expire,created,name,trunc,capabilities,allowed_project_ids,scope,scope_revision,last_active FROM api_keys WHERE account_id=$1::UUID ORDER BY created DESC",
    [account_id],
  );
  return rows;
}

async function getApiKey({ id, account_id }) {
  const pool = getPool();
  await ensureApiKeysV2Schema();
  const { rows } = await pool.query(
    "SELECT id,key_id,account_id,expire,created,name,trunc,capabilities,allowed_project_ids,scope,scope_revision,last_active FROM api_keys WHERE id=$1 AND account_id=$2",
    [id, account_id],
  );
  return rows[0];
}

// We require the account_id here even though the id would technically suffice,
// so a user can't just delete random api keys they don't own.
//
// A host monitoring key's end is also written to central_log
// (api_key_monitoring_revoked): by its owner (this path), an admin's revoke
// (actor_account_id) or the owner's account deletion (reason).
export async function deleteApiKey({
  account_id,
  id,
  actor_account_id,
  reason = "owner_deleted",
}: {
  account_id: string;
  id: number;
  actor_account_id?: string | null;
  reason?: string;
}) {
  const pool = getPool();
  const existing = await getApiKey({ id, account_id });
  const account = existing?.key_id
    ? await getClusterAccountById(account_id)
    : undefined;
  if (existing?.key_id && !account?.home_bay_id) {
    throw new Error(`unable to resolve home bay for account ${account_id}`);
  }
  const monitoring =
    existing != null && isHostMonitoringApiKeyPrincipal(existing);
  if (monitoring) {
    // A host monitoring key's end is on record or it doesn't end: the delete,
    // both audit events and the queued directory removal commit together.
    const client = await pool.connect();
    let queued: string[] = [];
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "DELETE FROM api_keys WHERE account_id=$1 AND id=$2 RETURNING id, key_id, capabilities, scope",
        [account_id, id],
      );
      queued = await recordHostMonitoringKeyEnds(client, rows, {
        account_id,
        home_bay_id: account?.home_bay_id ?? getConfiguredBayId(),
        actor_account_id:
          actor_account_id === undefined ? account_id : actor_account_id,
        reason,
      });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    // (after commit; never fails the committed delete: a failure stays
    //  queued and is retried)
    await flushApiKeyDirectoryCleanups(queued).catch(() => {});
    return;
  }
  await pool.query("DELETE FROM api_keys WHERE account_id=$1 AND id=$2", [
    account_id,
    id,
  ]);
  if (existing?.key_id) {
    await deleteClusterAccountApiKeyDirectoryEntry({
      key_id: existing.key_id,
      account_id,
      home_bay_id: account!.home_bay_id,
    });
  }
  if (existing != null) {
    await recordApiKeyAuditEvent({
      event: "api_key_deleted",
      value: {
        account_id,
        api_key_id: existing.id,
        key_id: existing.key_id,
        source: "account-api-key-management",
      },
    });
  }
}

async function numKeys(account_id: string): Promise<number> {
  const pool = getPool();
  const { rows } = await pool.query(
    "SELECT COUNT(*) AS count FROM api_keys WHERE account_id=$1",
    [account_id],
  );
  return rows[0].count;
}

export async function createApiKey({
  account_id,
  expire,
  name,
  capabilities,
  allowed_project_ids,
  scope: requestedScope,
  hostMonitoring = false,
}: {
  account_id: string;
  expire?: Date | null;
  name: string;
  capabilities?: ApiKeyCapability[];
  allowed_project_ids?: string[];
  scope?: ApiKeyScope;
  /** only the admin mint of a host-monitoring key sets this */
  hostMonitoring?: boolean;
}): Promise<ApiKeyType> {
  await assertAccountTrustedForProductAccess(account_id, "create API keys");
  const pool = getPool();
  await ensureApiKeysV2Schema();
  if (
    requestedScope != null &&
    (capabilities != null || allowed_project_ids != null)
  ) {
    throw Error(
      "provide either versioned scope or legacy capabilities, not both",
    );
  }
  const scope =
    requestedScope == null
      ? normalizeApiKeyScope({ capabilities, allowed_project_ids })
      : { capabilities: [], allowed_project_ids: [] };
  const canonicalScope =
    requestedScope == null ? null : normalizeApiKeyScopeV1(requestedScope);
  const monitoring =
    isHostMonitoringApiKeyScope(canonicalScope) ||
    scope.capabilities.includes(HOST_MONITORING_API_KEY_CAPABILITY);
  if (monitoring !== hostMonitoring) {
    throw Error(
      monitoring
        ? "host monitoring keys are made only by an admin's mint"
        : "not a host monitoring key",
    );
  }
  if (canonicalScope != null) {
    await assertScopeProjectsCollaborator({
      account_id,
      scope: canonicalScope,
    });
  }
  if ((await numKeys(account_id)) >= MAX_API_KEYS) {
    throw Error(
      `There is a limit of ${MAX_API_KEYS} per account; please delete some api keys.`,
    );
  }
  const { key, secret, trunc, hash } = await withApiKeyIssuance(
    pool,
    account_id,
    async (client, issuance_sequence) => {
      const { rows } = await client.query(
        "INSERT INTO api_keys(account_id,created,expire,name,key_id,capabilities,allowed_project_ids,scope,scope_revision,issuance_sequence) VALUES($1,NOW(),$2,$3,$4,$5,$6,$7::JSONB,1,$8::BIGINT) RETURNING id,key_id,account_id,expire,created,name,capabilities,allowed_project_ids,scope,scope_revision,last_active",
        [
          account_id,
          expire,
          name,
          randomBase64Url(API_KEY_ID_BYTES),
          scope.capabilities,
          scope.allowed_project_ids,
          canonicalScope == null ? null : JSON.stringify(canonicalScope),
          issuance_sequence,
        ],
      );
      const { id, key_id } = rows[0];
      // Note that tokenHash is NOT a "function" -- due to salt every time you call it, the output is different!
      // Thus we have to do this little trick.
      // v2 keys use a random key_id for lookup, not the local integer id.
      const secret = createApiKeySecret({ key_id });
      const trunc = truncApiKey(secret);
      const hash = tokenHash(secret);
      await client.query("UPDATE api_keys SET trunc=$1,hash=$2 WHERE id=$3", [
        trunc,
        hash,
        id,
      ]);
      return { key: rows[0], secret, trunc, hash };
    },
  );
  const { id, key_id } = key;
  await syncAccountApiKeyDirectory({
    key_id,
    account_id,
    hash,
    capabilities: scope.capabilities,
    allowed_project_ids: scope.allowed_project_ids,
    scope: canonicalScope,
    scope_revision: 1,
    expire: expire ?? null,
    last_active: null,
  });
  await recordApiKeyAuditEvent({
    event: "api_key_created",
    value: {
      account_id,
      api_key_id: id,
      key_id,
      source: "account-api-key-management",
    },
  });
  return { ...key, trunc, secret };
}

async function updateApiKey({ apiKey, account_id, regrant = false }) {
  log.debug("udpateApiKey", apiKey);
  const pool = getPool();
  const {
    id,
    key_id,
    expire,
    name,
    capabilities,
    allowed_project_ids,
    scope,
    last_active,
  } = apiKey;
  const update = async (db, issuance_sequence: string | null) => {
    const result = await db.query(
      `UPDATE api_keys SET expire=$3,name=$4,capabilities=$5,
            allowed_project_ids=$6,scope=$7::JSONB,last_active=$8,
            scope_revision=COALESCE(scope_revision,1)+1,
            issuance_sequence=COALESCE($9::BIGINT,issuance_sequence)
      WHERE id=$1 AND account_id=$2
        AND NOT EXISTS (
          SELECT 1 FROM agent_cocalc_connector_turns
            WHERE key_id=api_keys.key_id AND account_id=$2
        )
      RETURNING scope_revision`,
      [
        id,
        account_id,
        expire,
        name,
        capabilities,
        allowed_project_ids,
        scope == null ? null : JSON.stringify(scope),
        last_active,
        issuance_sequence,
      ],
    );
    if (!result.rows[0]) {
      throw Error("API key was deleted or is managed by a connector");
    }
    return result;
  };
  // Explicit scope consent is new delegation, serialized with membership-loss
  // watermarks. Metadata edits must not revive a previously revoked grant.
  const { rows: updatedRows } = regrant
    ? await withApiKeyIssuance(pool, account_id, update)
    : await update(pool, null);
  const { rows } = await pool.query(
    "SELECT hash FROM api_keys WHERE id=$1 AND account_id=$2",
    [id, account_id],
  );
  const hash = `${rows[0]?.hash ?? ""}`.trim();
  if (hash) {
    await syncAccountApiKeyDirectory({
      key_id,
      account_id,
      hash,
      capabilities,
      allowed_project_ids,
      scope,
      scope_revision: Number(updatedRows[0].scope_revision),
      expire: expire ?? null,
      last_active: last_active ?? null,
    });
  }
}

//api_key.slice(0, 3) + "..." + api_key.slice(-4)
// This function does no auth checks.
async function doManageApiKeys({
  action,
  account_id,
  name,
  expire,
  capabilities,
  allowed_project_ids,
  scope,
  id,
}) {
  switch (action) {
    case "get":
      if (!id) {
        return await getApiKeys(account_id);
      } else {
        return [await getApiKey({ id, account_id })];
      }

    case "delete":
      // delete key with given id
      await deleteApiKey({ account_id, id });
      break;

    case "create":
      // creates a key with given name (if given)
      return [
        await createApiKey({
          account_id,
          name,
          expire,
          capabilities,
          allowed_project_ids,
          scope,
        }),
      ];

    case "edit": // change the name or expire time
      const apiKey = await getApiKey({ id, account_id });
      if (apiKey == null) {
        throw Error(`no api key with id ${id}`);
      }
      if (
        isHostMonitoringApiKeyPrincipal(apiKey) ||
        isHostMonitoringApiKeyScope(scope) ||
        (capabilities ?? []).includes(HOST_MONITORING_API_KEY_CAPABILITY)
      ) {
        throw Error(
          "host monitoring keys can't be edited; mint a new one and delete this one",
        );
      }
      let changed = false;
      if (name != null && apiKey.name != name) {
        apiKey.name = name;
        changed = true;
      }
      if (expire !== undefined && apiKey.expire != expire) {
        apiKey.expire = expire;
        changed = true;
      }
      if (
        scope !== undefined &&
        (capabilities !== undefined || allowed_project_ids !== undefined)
      ) {
        throw Error(
          "provide either versioned scope or legacy capabilities, not both",
        );
      }
      if (scope !== undefined) {
        apiKey.scope = normalizeApiKeyScopeV1(scope);
        await assertScopeProjectsCollaborator({
          account_id,
          scope: apiKey.scope,
        });
        apiKey.capabilities = [];
        apiKey.allowed_project_ids = [];
        changed = true;
      } else if (
        capabilities !== undefined ||
        allowed_project_ids !== undefined
      ) {
        if (apiKey.scope != null) {
          throw Error("edit versioned keys using the versioned scope");
        }
        const scope = normalizeApiKeyScope({
          capabilities: capabilities ?? apiKey.capabilities,
          allowed_project_ids:
            allowed_project_ids ?? apiKey.allowed_project_ids,
        });
        apiKey.capabilities = scope.capabilities;
        apiKey.allowed_project_ids = scope.allowed_project_ids;
        changed = true;
      }
      if (changed) {
        await updateApiKey({
          apiKey,
          account_id,
          regrant:
            scope !== undefined ||
            capabilities !== undefined ||
            allowed_project_ids !== undefined,
        });
      }
      break;
  }
}

/*
Get the account that has the given api key,
or returns undefined if there is no such account, or if the account
that owns the api key is banned.

Record that access happened by updating last_active.
*/
export async function getAccountWithApiKey(
  secret: string,
  {
    recordActivity = true,
    allowHostMonitoringKey = false,
  }: {
    recordActivity?: boolean;
    /** only the HTTP hub route sets this: a host-monitoring key is refused
     * everywhere else */
    allowHostMonitoringKey?: boolean;
  } = {},
): Promise<ApiKeyPrincipal | undefined> {
  // (activity is recorded only once the key is accepted below: a refused
  //  presentation never counts as a use)
  const principal = await resolveApiKeyPrincipal(secret, {
    recordActivity: false,
  });
  // (on the final principal, from either branch: this bay's rows or the
  //  cluster directory for a key homed on another bay)
  if (
    principal != null &&
    !allowHostMonitoringKey &&
    isHostMonitoringApiKeyPrincipal(principal)
  ) {
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        account_id: principal.account_id,
        api_key_id: principal.api_key_id,
        key_id: principal.key_id,
        source: "api-key-auth",
        reason: "a host monitoring key is only accepted by its one hub method",
        code: "api_key_monitoring_only",
      },
    });
    return undefined;
  }
  // (a host monitoring key's use is recorded by its one route, once that
  //  accepts the call: method, rate limit and admin check passed)
  if (
    principal != null &&
    recordActivity &&
    !isHostMonitoringApiKeyPrincipal(principal)
  ) {
    await recordApiKeyUse(principal);
  }
  return principal;
}

/** A use of an accepted key: its last_active on this bay's row (a key
 * homed here), the cluster directory's (every key), and an audit row. */
export async function recordApiKeyUse(
  principal: ApiKeyPrincipal,
): Promise<void> {
  const local = principal.api_key_id > 0;
  if (local) {
    await getPool().query("UPDATE api_keys SET last_active=NOW() WHERE id=$1", [
      principal.api_key_id,
    ]);
  }
  await touchClusterAccountApiKeyDirectoryEntry({ key_id: principal.key_id });
  recordApiKeyAuditEventSoon({
    event: "api_key_used",
    value: {
      account_id: principal.account_id,
      api_key_id: principal.api_key_id,
      key_id: principal.key_id,
      source: local ? "api-key-auth-local" : "api-key-auth-directory",
    },
  });
}

async function resolveApiKeyPrincipal(
  secret: string,
  { recordActivity }: { recordActivity: boolean },
): Promise<ApiKeyPrincipal | undefined> {
  log.debug("getAccountWithApiKey");
  // This read is also the socket revalidation authority. A query cache both
  // delays revocation and mixes stale revisions with fresh membership checks.
  const pool = getPool();
  await ensureApiKeysV2Schema();

  const v2 = parseApiKeyV2(secret);
  if (!v2) {
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        source: "api-key-auth",
        reason: "invalid API key format",
        code: "api_key_invalid_format",
      },
    });
    return undefined;
  }
  const { rows } = await pool.query(
    "SELECT id,key_id,account_id,hash,expire,capabilities,allowed_project_ids,scope,scope_revision FROM api_keys WHERE key_id=$1",
    [v2.key_id],
  );
  if (rows.length > 0) {
    const owner = await getClusterAccountById(rows[0].account_id);
    if (owner?.home_bay_id === getConfiguredBayId()) {
      return await checkApiKeyRows({
        rows,
        secret,
        key_id: v2.key_id,
        recordActivity,
      });
    }
  }
  return await checkClusterAccountApiKeyDirectoryEntry({
    secret,
    key_id: v2.key_id,
    recordActivity,
  });
}

async function checkApiKeyRows({
  rows,
  secret,
  key_id,
  recordActivity,
}: {
  rows: any[];
  secret: string;
  key_id: string;
  recordActivity: boolean;
}): Promise<ApiKeyPrincipal | undefined> {
  if (rows.length == 0) return undefined;
  await ensureAccountSecurityStateReady();
  if (isAccountBannedCached(rows[0].account_id)) {
    log.debug("getAccountWithApiKey: banned api key ", rows[0]?.account_id);
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        account_id: rows[0].account_id,
        api_key_id: rows[0].id,
        key_id: rows[0].key_id ?? key_id,
        source: "api-key-auth-local",
        reason: "account is banned",
        code: "api_key_account_banned",
      },
    });
    return;
  }
  if (verifyToken(secret, rows[0].hash)) {
    const { expire } = rows[0];
    if (expire != null && expire.valueOf() <= Date.now()) {
      // Renewal may have committed since this read. Deny the stale request;
      // leave deletion to explicit revocation or expiry-aware maintenance.
      recordApiKeyAuditEventSoon({
        event: "api_key_denied",
        value: {
          account_id: rows[0].account_id,
          api_key_id: rows[0].id,
          key_id: rows[0].key_id ?? key_id,
          source: "api-key-auth-local",
          reason: "API key is expired",
          code: "api_key_expired",
        },
      });
      return undefined;
    }
    let scope: ApiKeyScope;
    const scopeRevision = Number(rows[0].scope_revision ?? 1);
    try {
      if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 1) {
        throw Error("invalid API key scope revision");
      }
      scope = effectiveApiKeyScope({
        scope: rows[0].scope,
        capabilities: rows[0].capabilities ?? [],
        allowed_project_ids: rows[0].allowed_project_ids ?? [],
      });
    } catch {
      recordApiKeyAuditEventSoon({
        event: "api_key_denied",
        value: {
          account_id: rows[0].account_id,
          api_key_id: rows[0].id,
          key_id,
          source: "api-key-auth-local",
          code: "api_key_invalid_scope",
        },
      });
      return undefined;
    }

    // Yes, caller definitely has a valid key.
    if (recordActivity) {
      await getPool().query(
        "UPDATE api_keys SET last_active=NOW() WHERE id=$1",
        [rows[0].id],
      );
    }
    if (rows[0].account_id) {
      if (recordActivity) {
        await touchClusterAccountApiKeyDirectoryEntry({ key_id });
        recordApiKeyAuditEventSoon({
          event: "api_key_used",
          value: {
            account_id: rows[0].account_id,
            api_key_id: rows[0].id,
            key_id: rows[0].key_id ?? key_id,
            source: "api-key-auth-local",
          },
        });
      }
      return {
        account_id: rows[0].account_id,
        api_key_id: rows[0].id,
        key_id: rows[0].key_id,
        auth_method: "api_key",
        capabilities: rows[0].capabilities ?? [],
        allowed_project_ids: rows[0].allowed_project_ids ?? [],
        scope,
        scope_revision: scopeRevision,
        ...(expire == null ? {} : { expire_ms: expire.valueOf() }),
      };
    }
  }
  recordApiKeyAuditEventSoon({
    event: "api_key_denied",
    value: {
      account_id: rows[0]?.account_id,
      api_key_id: rows[0]?.id,
      key_id: rows[0]?.key_id ?? key_id,
      source: "api-key-auth-local",
      reason: "API key secret does not match",
      code: "api_key_secret_mismatch",
    },
  });
  return undefined;
}

async function checkClusterAccountApiKeyDirectoryEntry({
  secret,
  key_id,
  recordActivity,
}: {
  secret: string;
  key_id: string;
  recordActivity: boolean;
}): Promise<ApiKeyPrincipal | undefined> {
  const v2 = parseApiKeyV2(secret);
  if (!v2) return undefined;
  const entry = await getClusterAccountApiKeyByKeyId(v2.key_id);
  if (!entry?.account_id || !entry.hash) {
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        key_id,
        source: "api-key-auth-directory",
        reason: "API key not found",
        code: "api_key_not_found",
      },
    });
    return undefined;
  }
  const account = await getClusterAccountById(entry.account_id);
  await ensureAccountSecurityStateReady();
  if (account?.banned || isAccountBannedCached(entry.account_id)) {
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        account_id: entry.account_id,
        key_id: entry.key_id,
        source: "api-key-auth-directory",
        reason: "account is banned",
        code: "api_key_account_banned",
      },
    });
    return undefined;
  }
  if (!verifyToken(secret, entry.hash)) {
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        account_id: entry.account_id,
        key_id: entry.key_id,
        source: "api-key-auth-directory",
        reason: "API key secret does not match",
        code: "api_key_secret_mismatch",
      },
    });
    return undefined;
  }
  if (entry.expire != null && entry.expire <= Date.now()) {
    // This replica is only a locator. Its stale expiry must never create a
    // permanent revocation tombstone for a key renewed at its account home.
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        account_id: entry.account_id,
        key_id: entry.key_id,
        source: "api-key-auth-directory",
        reason: "API key is expired",
        code: "api_key_expired",
      },
    });
    return undefined;
  }
  // A replicated directory entry is a locator, never the authorization source.
  // The home row may already have been deleted or narrowed while propagation failed.
  const { getApiKeyAuthorizationState } =
    await import("./key-authorization-state");
  const authoritative = await getApiKeyAuthorizationState({
    account_id: entry.account_id,
    key_id: v2.key_id,
  });
  if (
    !authoritative ||
    authoritative.hash !== entry.hash ||
    authoritative.scope_revision !== Number(entry.scope_revision ?? 1) ||
    (authoritative.expire_ms ?? null) !== (entry.expire ?? null)
  ) {
    return undefined;
  }
  let scope: ApiKeyScope;
  const scopeRevision = Number(entry.scope_revision ?? 1);
  try {
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 1) {
      throw Error("invalid API key scope revision");
    }
    scope = effectiveApiKeyScope({
      scope: entry.scope ?? undefined,
      capabilities: (entry.capabilities ?? []) as ApiKeyCapability[],
      allowed_project_ids: entry.allowed_project_ids ?? [],
    });
    if (JSON.stringify(scope) !== JSON.stringify(authoritative.scope)) {
      return undefined;
    }
  } catch {
    recordApiKeyAuditEventSoon({
      event: "api_key_denied",
      value: {
        account_id: entry.account_id,
        key_id: entry.key_id,
        source: "api-key-auth-directory",
        code: "api_key_invalid_scope",
      },
    });
    return undefined;
  }
  if (recordActivity) {
    await touchClusterAccountApiKeyDirectoryEntry({ key_id: v2.key_id });
    recordApiKeyAuditEventSoon({
      event: "api_key_used",
      value: {
        account_id: entry.account_id,
        api_key_id: -1,
        key_id: entry.key_id,
        source: "api-key-auth-directory",
      },
    });
  }
  return {
    account_id: entry.account_id,
    api_key_id: -1,
    key_id: entry.key_id,
    auth_method: "api_key",
    capabilities: (entry.capabilities ?? []) as ApiKeyCapability[],
    allowed_project_ids: entry.allowed_project_ids ?? [],
    scope,
    scope_revision: scopeRevision,
    ...(entry.expire == null ? {} : { expire_ms: entry.expire }),
  };
}
