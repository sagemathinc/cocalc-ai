/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool, { getCachedReadPool } from "@cocalc/database/pool";
import { getLogger } from "@cocalc/backend/logger";
import searchLocalAccounts from "@cocalc/server/accounts/search";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type {
  AccountApiKeyDirectoryEntry,
  AccountDirectoryEntry,
} from "@cocalc/conat/inter-bay/api";
import {
  ADMIN_SEARCH_LIMIT,
  USER_SEARCH_LIMIT,
  type UserSearchResult,
} from "@cocalc/util/db-schema/accounts";
import { getAdminAccountMembershipStatusMap } from "@cocalc/server/membership/admin-account-status";
import {
  displayNameFromAccount,
  legacyNamePartsFromDisplayName,
} from "@cocalc/util/accounts/display-name";
import {
  cmp,
  isValidUUID,
  is_valid_email_address as isValidEmailAddress,
  parse_user_search as parseUserSearch,
} from "@cocalc/util/misc";
import {
  HARD_MAX_USER_SEARCH_RESULTS,
  parseUserSearchQuery,
} from "@cocalc/server/accounts/user-search-policy";
import { verifiedEmailAddressSql } from "@cocalc/server/accounts/verified-email-address";

const logger = getLogger("server:accounts:cluster-directory");

const TABLE = "cluster_account_directory";
const API_KEY_TABLE = "cluster_account_api_key_directory";
const FINANCIAL_IDENTITY_TABLE = "financial_approval_identities";

function normalizedEmail(value: string): string {
  return `${value ?? ""}`.trim().toLowerCase();
}

function normalizedHomeBayId(value: string): string {
  return `${value ?? ""}`.trim() || getConfiguredBayId();
}

function activeDirectoryAccountSql(alias = TABLE): string {
  return `NOT (
    COALESCE(NULLIF(BTRIM(${alias}.home_bay_id), ''), $CURRENT_BAY$::TEXT) = $CURRENT_BAY$::TEXT
    AND NOT EXISTS (
      SELECT 1
        FROM accounts active_account
       WHERE active_account.account_id=${alias}.account_id
         AND active_account.deleted IS NOT TRUE
    )
  )`;
}

function withCurrentBayParam(sql: string, param: string): string {
  return sql.replace(/\$CURRENT_BAY\$/g, param);
}

async function clusterAccountDirectoryColumnExists(
  column_name: string,
): Promise<boolean> {
  const { rows } = await getPool().query<{ exists: boolean }>(
    `
    SELECT EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = $1
         AND column_name = $2
    ) AS exists
    `,
    [TABLE, column_name],
  );
  return rows[0]?.exists === true;
}

async function addClusterAccountDirectoryColumnIfMissing(
  column_name: string,
  definition: string,
): Promise<void> {
  if (await clusterAccountDirectoryColumnExists(column_name)) {
    return;
  }
  await getPool().query(
    `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS ${definition}`,
  );
}

type BanEmailEquivalenceRule = {
  canonical: string;
  domains: string[];
  local_part: string;
  strip_dots?: boolean;
  strip_plus?: boolean;
  separator?: "-";
  require_separator?: boolean;
};

const MICROSOFT_PLUS_DOMAINS = new Set([
  "hotmail.com",
  "live.com",
  "msn.com",
  "outlook.com",
]);

const PROTON_PLUS_DOMAINS = new Set([
  "pm.me",
  "proton.me",
  "protonmail.ch",
  "protonmail.com",
]);

function emailPartsForBanEquivalence(
  email_address: string | undefined,
): { local: string; domain: string } | undefined {
  const email = normalizedEmail(`${email_address ?? ""}`);
  const at = email.lastIndexOf("@");
  if (at <= 0) {
    return undefined;
  }
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!local || !domain) {
    return undefined;
  }
  return { local, domain };
}

function banEmailEquivalenceRule(
  email_address: string | undefined,
): BanEmailEquivalenceRule | undefined {
  const parts = emailPartsForBanEquivalence(email_address);
  if (!parts) {
    return undefined;
  }
  const { local, domain } = parts;
  if (domain === "gmail.com" || domain === "googlemail.com") {
    const local_part = local.split("+", 1)[0].replace(/\./g, "");
    if (!local_part) {
      return undefined;
    }
    return {
      canonical: `${local_part}@gmail.com`,
      domains: ["gmail.com", "googlemail.com"],
      local_part,
      strip_dots: true,
      strip_plus: true,
    };
  }
  if (MICROSOFT_PLUS_DOMAINS.has(domain)) {
    const local_part = local.split("+", 1)[0];
    if (!local_part) {
      return undefined;
    }
    return {
      canonical: `${local_part}@${domain}`,
      domains: [domain],
      local_part,
      strip_plus: true,
    };
  }
  if (PROTON_PLUS_DOMAINS.has(domain)) {
    const local_part = local.split("+", 1)[0];
    if (!local_part) {
      return undefined;
    }
    return {
      canonical: `${local_part}@${domain}`,
      domains: [domain],
      local_part,
      strip_plus: true,
    };
  }
  if (domain === "yahoo.com") {
    const hyphen = local.indexOf("-");
    if (hyphen <= 0 || hyphen === local.length - 1) {
      return undefined;
    }
    const local_part = local.slice(0, hyphen);
    return {
      canonical: `${local_part}-*@yahoo.com`,
      domains: ["yahoo.com"],
      local_part,
      separator: "-",
      require_separator: true,
    };
  }
  return undefined;
}

export function canonicalEmailForBanEquivalence(
  email_address: string | undefined,
): string | undefined {
  return banEmailEquivalenceRule(email_address)?.canonical;
}

// Run once per process: the setup includes ALTER TABLE, which takes an ACCESS
// EXCLUSIVE lock even when nothing changes and queues every later query on the
// table behind any open transaction (production outage 2026-10-06).
let clusterAccountDirectorySchemaReady: Promise<void> | undefined;

export async function ensureClusterAccountDirectorySchema(): Promise<void> {
  // Share one setup among concurrent callers; retry after a failure.
  clusterAccountDirectorySchemaReady ??=
    createClusterAccountDirectorySchema().catch((err) => {
      clusterAccountDirectorySchemaReady = undefined;
      throw err;
    });
  await clusterAccountDirectorySchemaReady;
}

async function createClusterAccountDirectorySchema(): Promise<void> {
  const pool = getPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      account_id UUID PRIMARY KEY,
      email_address VARCHAR(254) NOT NULL UNIQUE,
      display_name VARCHAR(254),
      first_name VARCHAR(254),
      last_name VARCHAR(254),
      home_bay_id VARCHAR(64) NOT NULL,
      created TIMESTAMP NOT NULL DEFAULT NOW(),
      last_active TIMESTAMP,
      banned BOOLEAN,
      email_address_verified BOOLEAN,
      provisioned BOOLEAN NOT NULL DEFAULT TRUE
    )
  `);
  await addClusterAccountDirectoryColumnIfMissing(
    "email_address_verified",
    "email_address_verified BOOLEAN",
  );
  // FINANCIAL_IDENTITY_TABLE is initialized by the canonical database schema,
  // not by directory reads/writes.
  await pool.query(`
    UPDATE ${TABLE}
       SET display_name = LEFT(
         BTRIM(
           CONCAT_WS(
             ' ',
             NULLIF(BTRIM(first_name), ''),
             NULLIF(BTRIM(last_name), '')
           )
         ),
         254
       )
     WHERE NULLIF(BTRIM(COALESCE(display_name, '')), '') IS NULL
       AND (
         NULLIF(BTRIM(COALESCE(first_name, '')), '') IS NOT NULL OR
         NULLIF(BTRIM(COALESCE(last_name, '')), '') IS NOT NULL
       )
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${TABLE}_home_bay_id_idx ON ${TABLE} (home_bay_id)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${TABLE}_lower_display_name_idx ON ${TABLE} (lower(display_name::text) text_pattern_ops)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${TABLE}_lower_first_name_idx ON ${TABLE} (lower(first_name::text) text_pattern_ops)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${TABLE}_lower_last_name_idx ON ${TABLE} (lower(last_name::text) text_pattern_ops)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${TABLE}_created_idx ON ${TABLE} (created)`,
  );
}

export async function ensureClusterAccountApiKeyDirectorySchema(): Promise<void> {
  const pool = getPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${API_KEY_TABLE} (
      key_id TEXT PRIMARY KEY,
      account_id UUID NOT NULL,
      home_bay_id VARCHAR(64) NOT NULL,
      hash TEXT NOT NULL,
      capabilities TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
      allowed_project_ids UUID[] NOT NULL DEFAULT '{}'::UUID[],
      scope JSONB,
      scope_revision INTEGER NOT NULL DEFAULT 1,
      expire TIMESTAMPTZ,
      last_active TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    )
  `);
  await pool.query(
    `ALTER TABLE ${API_KEY_TABLE} ADD COLUMN IF NOT EXISTS capabilities TEXT[] NOT NULL DEFAULT '{}'::TEXT[]`,
  );
  await pool.query(
    `ALTER TABLE ${API_KEY_TABLE} ADD COLUMN IF NOT EXISTS allowed_project_ids UUID[] NOT NULL DEFAULT '{}'::UUID[]`,
  );
  await pool.query(
    `ALTER TABLE ${API_KEY_TABLE} ADD COLUMN IF NOT EXISTS scope JSONB`,
  );
  await pool.query(
    `ALTER TABLE ${API_KEY_TABLE} ADD COLUMN IF NOT EXISTS scope_revision INTEGER NOT NULL DEFAULT 1`,
  );
  await pool.query(
    `ALTER TABLE ${API_KEY_TABLE} ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${API_KEY_TABLE}_account_idx ON ${API_KEY_TABLE} (account_id)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ${API_KEY_TABLE}_home_bay_idx ON ${API_KEY_TABLE} (home_bay_id)`,
  );
}

function canonicalLocalEntry(row: any): AccountDirectoryEntry {
  const display_name =
    displayNameFromAccount({
      display_name: row.display_name,
      first_name: row.first_name,
      last_name: row.last_name,
    }) || undefined;
  const legacyNameParts = legacyNamePartsFromDisplayName(display_name);
  return {
    account_id: row.account_id,
    display_name,
    first_name: legacyNameParts.first_name || undefined,
    last_name: legacyNameParts.last_name || undefined,
    email_address: row.email_address ?? undefined,
    home_bay_id: `${row.home_bay_id ?? ""}`.trim() || getConfiguredBayId(),
    created:
      row.created instanceof Date
        ? row.created.valueOf()
        : (row.created ?? undefined),
    last_active:
      row.last_active instanceof Date
        ? row.last_active.valueOf()
        : (row.last_active ?? undefined),
    banned: row.banned == null ? undefined : !!row.banned,
    email_address_verified:
      row.email_address_verified == null
        ? undefined
        : !!row.email_address_verified,
  };
}

function canonicalDirectoryEntry(row: any): AccountDirectoryEntry {
  const display_name =
    displayNameFromAccount({
      display_name: row.display_name,
      first_name: row.first_name,
      last_name: row.last_name,
    }) || undefined;
  const legacyNameParts = legacyNamePartsFromDisplayName(display_name);
  return {
    account_id: row.account_id,
    display_name,
    first_name: legacyNameParts.first_name || undefined,
    last_name: legacyNameParts.last_name || undefined,
    email_address: row.email_address ?? undefined,
    home_bay_id: normalizedHomeBayId(row.home_bay_id),
    created:
      row.created instanceof Date
        ? row.created.valueOf()
        : (row.created ?? undefined),
    last_active:
      row.last_active instanceof Date
        ? row.last_active.valueOf()
        : (row.last_active ?? undefined),
    banned: row.banned == null ? undefined : !!row.banned,
    email_address_verified:
      row.email_address_verified == null
        ? undefined
        : !!row.email_address_verified,
  };
}

function canonicalApiKeyDirectoryEntry(row: any): AccountApiKeyDirectoryEntry {
  return {
    key_id: row.key_id,
    account_id: row.account_id,
    home_bay_id: normalizedHomeBayId(row.home_bay_id),
    hash: row.hash,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    allowed_project_ids: Array.isArray(row.allowed_project_ids)
      ? row.allowed_project_ids
      : [],
    scope: row.scope ?? null,
    scope_revision: Number(row.scope_revision ?? 1),
    expire:
      row.expire instanceof Date ? row.expire.valueOf() : (row.expire ?? null),
    last_active:
      row.last_active instanceof Date
        ? row.last_active.valueOf()
        : (row.last_active ?? null),
  };
}

async function getLocalAccountById(
  account_id: string,
): Promise<AccountDirectoryEntry | null> {
  if (!isValidUUID(account_id)) {
    return null;
  }
  // Direct account lookups are used for routing and write fencing, so they must
  // read the primary immediately after rehome updates rather than a possibly
  // stale read pool.
  const { rows } = await getPool().query(
    `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
            created, last_active, banned, email_address_verified
       FROM accounts
      WHERE account_id=$1
        AND (deleted IS NULL OR deleted=FALSE)
      LIMIT 1`,
    [account_id],
  );
  return rows[0] ? canonicalLocalEntry(rows[0]) : null;
}

async function getLocalAccountByEmail(
  email_address: string,
): Promise<AccountDirectoryEntry | null> {
  const email = normalizedEmail(email_address);
  if (!email) {
    return null;
  }
  // Direct account lookups are used for routing and write fencing, so they must
  // read the primary immediately after rehome updates rather than a possibly
  // stale read pool.
  const { rows } = await getPool().query(
    `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
            created, last_active, banned, email_address_verified
      FROM accounts
      WHERE email_address=$1
        AND COALESCE(NULLIF(BTRIM(home_bay_id), ''), $2::TEXT) = $2::TEXT
        AND (deleted IS NULL OR deleted=FALSE)
      LIMIT 1`,
    [email, getConfiguredBayId()],
  );
  return rows[0] ? canonicalLocalEntry(rows[0]) : null;
}

async function getDirectoryAccountById(
  account_id: string,
): Promise<AccountDirectoryEntry | null> {
  if (!isValidUUID(account_id)) {
    return null;
  }
  await ensureClusterAccountDirectorySchema();
  // Direct directory lookups are the cluster routing source of truth.
  const { rows } = await getPool().query(
    `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
            created, last_active, banned, email_address_verified
       FROM ${TABLE}
      WHERE account_id=$1
        AND provisioned=TRUE
        AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$2")}
      LIMIT 1`,
    [account_id, getConfiguredBayId()],
  );
  return rows[0] ? canonicalDirectoryEntry(rows[0]) : null;
}

/**
 * The account's home bay from the directory table itself (the routing
 * source of truth), and no other field: for the federated token broker's
 * home-bay binding (G3b design v3.3.2), which must never read a bay-local
 * row, a merged entry or a cache.
 */
export async function getDirectoryHomeBayId(
  account_id: string,
): Promise<string | undefined> {
  if (!isValidUUID(account_id)) return;
  await ensureClusterAccountDirectorySchema();
  const { rows } = await getPool().query(
    `SELECT home_bay_id
       FROM ${TABLE}
      WHERE account_id=$1
        AND provisioned=TRUE
        AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$2")}
      LIMIT 1`,
    [account_id, getConfiguredBayId()],
  );
  const home = `${rows[0]?.home_bay_id ?? ""}`.trim();
  return home || undefined;
}

async function getDirectoryAccountByEmail(
  email_address: string,
): Promise<AccountDirectoryEntry | null> {
  const email = normalizedEmail(email_address);
  if (!email) {
    return null;
  }
  await ensureClusterAccountDirectorySchema();
  // Direct directory lookups are the cluster routing source of truth.
  const { rows } = await getPool().query(
    `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
            created, last_active, banned, email_address_verified
       FROM ${TABLE}
      WHERE email_address=$1
        AND provisioned=TRUE
        AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$2")}
      LIMIT 1`,
    [email, getConfiguredBayId()],
  );
  return rows[0] ? canonicalDirectoryEntry(rows[0]) : null;
}

export async function getClusterAccountApiKeyByKeyIdDirect(
  key_id: string,
): Promise<AccountApiKeyDirectoryEntry | null> {
  const normalized = `${key_id ?? ""}`.trim();
  if (!normalized) {
    return null;
  }
  await ensureClusterAccountApiKeyDirectorySchema();
  const { rows } = await getPool().query(
    `SELECT key_id, account_id, home_bay_id, hash, capabilities, allowed_project_ids, scope, scope_revision, expire, last_active
       FROM ${API_KEY_TABLE}
      WHERE key_id=$1
        AND revoked_at IS NULL
      LIMIT 1`,
    [normalized],
  );
  return rows[0] ? canonicalApiKeyDirectoryEntry(rows[0]) : null;
}

async function searchDirectoryAccounts({
  query,
  limit,
  admin,
  only_email,
}: {
  query: string;
  limit: number;
  admin: boolean;
  only_email: boolean;
}): Promise<AccountDirectoryEntry[]> {
  const normalizedQuery = `${query ?? ""}`.trim().toLowerCase();
  if (!normalizedQuery || limit <= 0) {
    return [];
  }
  await ensureClusterAccountDirectorySchema();
  // Admins search right after changing an account (banning it, say), so
  // only ordinary users' searches are cached.
  // query-cache-ok: display: directory search results (non-admin only)
  const cached = getCachedReadPool("medium", { label: "directory-search" });
  const pool = admin ? getPool() : cached;

  if (isValidUUID(normalizedQuery)) {
    const direct = await getDirectoryAccountById(normalizedQuery);
    return direct ? [direct] : [];
  }
  if (isValidEmailAddress(normalizedQuery)) {
    const direct = await getDirectoryAccountByEmail(normalizedQuery);
    return direct ? [direct] : [];
  }

  const { string_queries, email_queries } = parseUserSearch(normalizedQuery);
  const result = new Map<string, AccountDirectoryEntry>();

  if (email_queries.length > 0) {
    const { rows } = await pool.query(
      `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
              created, last_active, banned, email_address_verified
        FROM ${TABLE}
       WHERE provisioned=TRUE
         AND email_address = ANY($1::TEXT[])
          AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$3")}
        LIMIT $2`,
      [email_queries, limit, getConfiguredBayId()],
    );
    for (const row of rows) {
      const entry = canonicalDirectoryEntry(row);
      result.set(entry.account_id, entry);
    }
  }

  if (!only_email) {
    const params: Array<string | number | boolean> = [
      limit,
      getConfiguredBayId(),
    ];
    const clauses: string[] = [];
    let idx = 3;
    for (const terms of string_queries) {
      const termClauses: string[] = [];
      for (const term of terms) {
        const value = `${term ?? ""}`.trim().toLowerCase();
        if (!value) continue;
        // (admins search for any part, as in the local accounts table; otherwise
        // they'd miss accounts of the other bays)
        params.push(admin ? `%${value}%` : `${value}%`);
        const param = `$${idx++}`;
        const columns = [
          `lower(display_name::text) LIKE ${param}`,
          `lower(first_name::text) LIKE ${param}`,
          `lower(last_name::text) LIKE ${param}`,
        ];
        if (admin) {
          columns.push(`lower(email_address::text) LIKE ${param}`);
        }
        termClauses.push(`(${columns.join(" OR ")})`);
      }
      if (termClauses.length > 0) {
        clauses.push(`(${termClauses.join(" AND ")})`);
      }
    }
    if (clauses.length > 0) {
      const { rows } = await pool.query(
        `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
                created, last_active, banned, email_address_verified
          FROM ${TABLE}
          WHERE provisioned=TRUE
            AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$2")}
            AND (${clauses.join(" OR ")})
          ORDER BY last_active DESC NULLS LAST, created DESC NULLS LAST, account_id
          LIMIT $1`,
        params,
      );
      for (const row of rows) {
        const entry = canonicalDirectoryEntry(row);
        result.set(entry.account_id, entry);
      }
    }
  }

  return [...result.values()]
    .sort(
      (a, b) =>
        -cmp(
          Math.max(a.last_active ?? 0, a.created ?? 0),
          Math.max(b.last_active ?? 0, b.created ?? 0),
        ),
    )
    .slice(0, limit);
}

export async function searchClusterAccountsByVerifiedEmailDomainsDirect({
  query,
  verified_email_domains,
  limit = 20,
}: {
  query: string;
  verified_email_domains: string[];
  limit?: number;
}): Promise<AccountDirectoryEntry[]> {
  const domains = [
    ...new Set(
      verified_email_domains
        .map((domain) => `${domain ?? ""}`.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const cappedLimit = Math.max(
    0,
    Math.min(Number(limit) || 20, HARD_MAX_USER_SEARCH_RESULTS),
  );
  if (domains.length === 0 || cappedLimit <= 0) {
    return [];
  }
  const parsed = parseUserSearchQuery(query);
  const params: Array<string | number | string[]> = [domains];
  const where: string[] = [];
  if (parsed.account_id) {
    params.push(parsed.account_id);
    where.push(`account_id=$${params.length}::UUID`);
  } else if (parsed.kind === "email") {
    params.push(parsed.email_queries[0]);
    where.push(`lower(email_address)=$${params.length}::TEXT`);
  } else {
    if (parsed.email_queries.length > 0) {
      params.push(parsed.email_queries);
      where.push(`lower(email_address)=ANY($${params.length}::TEXT[])`);
    }
    for (const terms of parsed.string_queries) {
      const clauses: string[] = [];
      for (const term of terms) {
        params.push(`%${term}%`);
        const pos = params.length;
        clauses.push(
          `(lower(display_name) LIKE $${pos}::TEXT OR lower(first_name) LIKE $${pos}::TEXT OR lower(last_name) LIKE $${pos}::TEXT)`,
        );
      }
      if (clauses.length > 0) {
        where.push(`(${clauses.join(" AND ")})`);
      }
    }
  }
  if (where.length === 0) {
    return [];
  }

  await ensureClusterAccountDirectorySchema();
  params.push(getConfiguredBayId(), cappedLimit);
  const currentBayParam = `$${params.length - 1}`;
  const limitParam = `$${params.length}`;
  const identityFields = `
    account_id,
    display_name,
    first_name,
    last_name,
    email_address,
    home_bay_id,
    created,
    last_active,
    banned
  `;
  const fields = `
    ${identityFields},
    email_address_verified
  `;
  const { rows } = await getPool().query(
    `
      WITH candidates AS (
        SELECT ${identityFields}, TRUE AS email_address_verified,
               0 AS source_rank
          FROM accounts
         WHERE deleted IS NOT TRUE
           AND COALESCE(
                 NULLIF(BTRIM(accounts.home_bay_id), ''),
                 ${currentBayParam}::TEXT
               ) = ${currentBayParam}::TEXT
           AND (${verifiedEmailAddressSql()})
           AND lower(split_part(email_address, '@', 2))=ANY($1::TEXT[])
        UNION ALL
        SELECT ${fields}, 1 AS source_rank
          FROM ${TABLE}
         WHERE provisioned=TRUE
           AND email_address_verified IS TRUE
           AND lower(split_part(email_address, '@', 2))=ANY($1::TEXT[])
           AND ${withCurrentBayParam(
             activeDirectoryAccountSql(),
             currentBayParam,
           )}
      ),
      deduped AS (
        SELECT DISTINCT ON (account_id) ${fields}, source_rank
          FROM candidates
         WHERE ${where.map((clause) => `(${clause})`).join(" OR ")}
         ORDER BY account_id, source_rank
      )
      SELECT ${fields}
        FROM deduped
       ORDER BY COALESCE(last_active, created) DESC NULLS LAST, account_id
       LIMIT ${limitParam}::INTEGER
    `,
    params,
  );
  return rows.map(canonicalDirectoryEntry);
}

function mergeEntries(
  entries: AccountDirectoryEntry[],
): AccountDirectoryEntry[] {
  const merged = new Map<string, AccountDirectoryEntry>();
  for (const entry of entries) {
    if (!entry?.account_id) continue;
    const current = merged.get(entry.account_id);
    if (!current) {
      merged.set(entry.account_id, entry);
      continue;
    }
    // Directory identity is authoritative once an account has moved away from
    // this bay. Retained source rows remain useful for migration bookkeeping,
    // but their old email and profile must never remain authentication aliases.
    if (normalizedHomeBayId(entry.home_bay_id ?? "") !== getConfiguredBayId()) {
      merged.set(entry.account_id, {
        ...current,
        ...entry,
        is_admin: current.is_admin ?? entry.is_admin,
        membership_class: current.membership_class ?? entry.membership_class,
        membership_label: current.membership_label ?? entry.membership_label,
        membership_source: current.membership_source ?? entry.membership_source,
        last_active: latestAccountActivity(
          current.last_active,
          entry.last_active,
        ),
      });
      continue;
    }
    merged.set(entry.account_id, {
      ...entry,
      display_name: current.display_name ?? entry.display_name,
      first_name: current.first_name ?? entry.first_name,
      last_name: current.last_name ?? entry.last_name,
      email_address: current.email_address ?? entry.email_address,
      email_address_verified:
        current.email_address_verified ?? entry.email_address_verified,
      is_admin: current.is_admin ?? entry.is_admin,
      last_active: latestAccountActivity(
        current.last_active,
        entry.last_active,
      ),
      // The directory is the cluster routing source of truth. A stale local
      // account row on the seed must not win after an attached-bay rehome.
      home_bay_id: entry.home_bay_id ?? current.home_bay_id,
    });
  }
  return [...merged.values()];
}

function latestAccountActivity(
  a?: number | null,
  b?: number | null,
): number | undefined {
  const times = [a, b].filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  return times.length === 0 ? undefined : Math.max(...times);
}

export async function getClusterAccountByIdDirect(
  account_id: string,
): Promise<AccountDirectoryEntry | null> {
  const [local, remote] = await Promise.all([
    getLocalAccountById(account_id),
    getDirectoryAccountById(account_id),
  ]);
  return (
    mergeEntries(
      [local, remote].filter(Boolean) as AccountDirectoryEntry[],
    )[0] ?? null
  );
}

export async function getClusterAccountByEmailDirect(
  email_address: string,
): Promise<AccountDirectoryEntry | null> {
  const [local, remote] = await Promise.all([
    getLocalAccountByEmail(email_address),
    getDirectoryAccountByEmail(email_address),
  ]);
  return (
    mergeEntries(
      [local, remote].filter(Boolean) as AccountDirectoryEntry[],
    )[0] ?? null
  );
}

export async function getClusterAccountsByIdsDirect(
  account_ids: string[],
): Promise<AccountDirectoryEntry[]> {
  const normalized = [...new Set(account_ids.filter(isValidUUID))];
  if (normalized.length === 0) {
    return [];
  }
  const pool = getPool();
  const [localRowsResult, directoryRowsResult] = await Promise.all([
    pool.query(
      `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
              created, last_active, banned, email_address_verified
         FROM accounts
        WHERE account_id = ANY($1::UUID[])
          AND (deleted IS NULL OR deleted=FALSE)`,
      [normalized],
    ),
    (async () => {
      await ensureClusterAccountDirectorySchema();
      return await pool.query(
        `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
                created, last_active, banned, email_address_verified
          FROM ${TABLE}
         WHERE account_id = ANY($1::UUID[])
            AND provisioned=TRUE
            AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$2")}`,
        [normalized, getConfiguredBayId()],
      );
    })(),
  ]);
  return mergeEntries([
    ...localRowsResult.rows.map(canonicalLocalEntry),
    ...directoryRowsResult.rows.map(canonicalDirectoryEntry),
  ]);
}

export async function deleteStaleLocalClusterAccountDirectoryEntryByEmail(
  email_address: string,
): Promise<void> {
  const email = normalizedEmail(email_address);
  if (!email) return;
  await ensureClusterAccountDirectorySchema();
  await getPool().query(
    `DELETE FROM ${TABLE}
      WHERE email_address=$1
        AND COALESCE(NULLIF(BTRIM(home_bay_id), ''), $2::TEXT) = $2::TEXT
        AND NOT EXISTS (
          SELECT 1
            FROM accounts active_account
           WHERE active_account.account_id=${TABLE}.account_id
             AND active_account.deleted IS NOT TRUE
        )`,
    [email, getConfiguredBayId()],
  );
}

export async function searchClusterAccountsDirect({
  query,
  limit,
  admin,
  only_email,
  verified_email_domains,
}: {
  query: string;
  limit?: number;
  admin?: boolean;
  only_email?: boolean;
  verified_email_domains?: string[];
}): Promise<AccountDirectoryEntry[]> {
  if (verified_email_domains != null) {
    return await searchClusterAccountsByVerifiedEmailDomainsDirect({
      query,
      verified_email_domains,
      limit,
    });
  }
  const cappedLimit = Math.min(
    Math.max(1, Number(limit ?? 20) || 20),
    admin ? ADMIN_SEARCH_LIMIT : USER_SEARCH_LIMIT,
  );
  const [local, remote] = await Promise.all([
    searchLocalAccounts({
      query,
      limit: cappedLimit,
      admin,
      only_email,
    }),
    searchDirectoryAccounts({
      query,
      limit: cappedLimit,
      admin: !!admin,
      only_email: !!only_email,
    }),
  ]);
  const normalizedLocal = (local as UserSearchResult[]).map((row) => ({
    ...row,
    home_bay_id: row.home_bay_id ?? getConfiguredBayId(),
  }));
  const result = mergeEntries([...normalizedLocal, ...remote])
    .sort(
      (a, b) =>
        -cmp(
          Math.max(a.last_active ?? 0, a.created ?? 0),
          Math.max(b.last_active ?? 0, b.created ?? 0),
        ),
    )
    .slice(0, cappedLimit);
  if (admin) {
    await attachAdminMembershipStatus(result);
  }
  return result;
}

async function attachAdminMembershipStatus(
  accounts: AccountDirectoryEntry[],
): Promise<void> {
  const statuses = await getAdminAccountMembershipStatusMap(
    accounts.map((account) => account.account_id),
  );
  for (const account of accounts) {
    const status = statuses.get(account.account_id);
    account.membership_class = status?.membership_class ?? "free";
    account.membership_label = status?.membership_label ?? "Free";
    account.membership_source = status?.membership_source ?? "free";
  }
}

export async function getClusterBanEquivalentEmailAccountsDirect({
  email_address,
  limit = 1000,
}: {
  email_address: string;
  limit?: number;
}): Promise<AccountDirectoryEntry[]> {
  const equivalence = banEmailEquivalenceRule(email_address);
  if (!equivalence) {
    return [];
  }
  const cappedLimit = Math.min(Math.max(1, Number(limit) || 1000), 1000);
  const rawLocalExpr = "lower(split_part(email_address, '@', 1))";
  let localExpr = rawLocalExpr;
  if (equivalence.strip_plus) {
    localExpr = `split_part(${localExpr}, '+', 1)`;
  }
  if (equivalence.separator === "-") {
    localExpr = `split_part(${localExpr}, '-', 1)`;
  }
  if (equivalence.strip_dots) {
    localExpr = `replace(${localExpr}, '.', '')`;
  }
  const separatorClause = equivalence.require_separator
    ? `AND position('-' in ${rawLocalExpr}) > 1
       AND position('-' in ${rawLocalExpr}) < length(${rawLocalExpr})`
    : "";
  const equivalentWhere = `
    ${localExpr}=$1
    AND lower(split_part(email_address, '@', 2))=ANY($2::TEXT[])
    ${separatorClause}
  `;
  const params = [equivalence.local_part, equivalence.domains, cappedLimit];
  const pool = getPool();
  const [localRowsResult, directoryRowsResult] = await Promise.all([
    pool.query(
      `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
              created, last_active, banned, email_address_verified
       FROM accounts
        WHERE (${equivalentWhere})
          AND email_address_verified ? email_address
          AND (deleted IS NULL OR deleted=FALSE)
        LIMIT $3`,
      params,
    ),
    (async () => {
      await ensureClusterAccountDirectorySchema();
      return await pool.query(
        `SELECT account_id, display_name, first_name, last_name, email_address, home_bay_id,
                created, last_active, banned, email_address_verified
          FROM ${TABLE}
          WHERE (${equivalentWhere})
            AND provisioned=TRUE
            AND ${withCurrentBayParam(activeDirectoryAccountSql(), "$4")}
          LIMIT $3`,
        [...params, getConfiguredBayId()],
      );
    })(),
  ]);
  return mergeEntries([
    ...localRowsResult.rows.map(canonicalLocalEntry),
    ...directoryRowsResult.rows.map(canonicalDirectoryEntry),
  ]).slice(0, cappedLimit);
}

export async function getClusterAccountHomeBayCountsDirect(): Promise<
  Record<string, number>
> {
  await ensureClusterAccountDirectorySchema();
  // Uncached: selectSignupHomeBay places new accounts by these counts.
  const { rows } = await getPool().query<{
    home_bay_id: string;
    count: string;
  }>(
    `SELECT home_bay_id, COUNT(*)::TEXT AS count
       FROM ${TABLE}
      WHERE provisioned=TRUE
      GROUP BY home_bay_id`,
  );
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const bay_id = normalizedHomeBayId(row.home_bay_id);
    counts[bay_id] = Math.max(0, Number(row.count ?? 0) || 0);
  }
  return counts;
}

export async function reserveClusterAccountDirectoryEntry({
  account_id,
  email_address,
  display_name,
  first_name,
  last_name,
  home_bay_id,
}: {
  account_id: string;
  email_address: string;
  display_name?: string;
  first_name?: string;
  last_name?: string;
  home_bay_id: string;
}): Promise<void> {
  await ensureClusterAccountDirectorySchema();
  await getPool().query(
    `INSERT INTO ${TABLE}
       (account_id, email_address, display_name, first_name, last_name, home_bay_id, provisioned)
     VALUES
       ($1, $2, $3, $4, $5, $6, FALSE)`,
    [
      account_id,
      normalizedEmail(email_address),
      displayNameFromAccount({ display_name, first_name, last_name }) || null,
      null,
      null,
      normalizedHomeBayId(home_bay_id),
    ],
  );
}

export async function markClusterAccountProvisioned({
  account_id,
  email_address,
  display_name,
  first_name,
  last_name,
  home_bay_id,
  email_address_verified,
}: {
  account_id: string;
  email_address: string;
  display_name?: string;
  first_name?: string;
  last_name?: string;
  home_bay_id: string;
  email_address_verified?: boolean;
}): Promise<void> {
  await ensureClusterAccountDirectorySchema();
  await getPool().query(
    `UPDATE ${TABLE}
        SET email_address=$2,
            display_name=$3,
            first_name=$4,
            last_name=$5,
            home_bay_id=$6,
            email_address_verified=$7,
            provisioned=TRUE
      WHERE account_id=$1`,
    [
      account_id,
      normalizedEmail(email_address),
      displayNameFromAccount({ display_name, first_name, last_name }) || null,
      null,
      null,
      normalizedHomeBayId(home_bay_id),
      !!email_address_verified,
    ],
  );
}

export async function updateClusterAccountHomeBayDirect({
  account_id,
  home_bay_id,
}: {
  account_id: string;
  home_bay_id: string;
}): Promise<AccountDirectoryEntry> {
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  const normalizedHomeBay = normalizedHomeBayId(home_bay_id);
  const entry = await getClusterAccountByIdDirect(account_id);
  if (!entry?.account_id) {
    throw new Error(`account ${account_id} not found`);
  }
  const { rowCount } = await getPool().query(
    `UPDATE ${TABLE}
        SET home_bay_id=$2
      WHERE account_id=$1`,
    [account_id, normalizedHomeBay],
  );
  if (rowCount !== 1) {
    throw new Error(`account ${account_id} not found`);
  }
  return {
    ...entry,
    home_bay_id: normalizedHomeBay,
  };
}

export async function updateClusterAccountEmailAddressDirect({
  account_id,
  email_address,
}: {
  account_id: string;
  email_address: string;
}): Promise<AccountDirectoryEntry> {
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  const email = normalizedEmail(email_address);
  if (!isValidEmailAddress(email)) {
    throw new Error("email address is not valid");
  }
  const current = await getClusterAccountByIdDirect(account_id);
  if (!current?.account_id) {
    throw new Error(`account ${account_id} not found`);
  }
  await ensureClusterAccountDirectorySchema();
  const { rows } = await getPool().query(
    `WITH directory_entry AS (
     INSERT INTO ${TABLE}
       (account_id, email_address, display_name, first_name, last_name, home_bay_id, provisioned)
     VALUES
       ($1, $2, $3, $4, $5, $6, TRUE)
     ON CONFLICT (account_id) DO UPDATE
        SET email_address=EXCLUDED.email_address,
            email_address_verified=FALSE,
            provisioned=TRUE
     RETURNING account_id, display_name, first_name, last_name, email_address, home_bay_id,
               created, last_active, banned, email_address_verified
    ), identity_update AS (
      INSERT INTO ${FINANCIAL_IDENTITY_TABLE} (account_id, email_address)
      SELECT account_id, email_address FROM directory_entry
      ON CONFLICT (account_id) DO UPDATE
        SET generation = CASE
              WHEN ${FINANCIAL_IDENTITY_TABLE}.email_address IS DISTINCT FROM EXCLUDED.email_address
              THEN ${FINANCIAL_IDENTITY_TABLE}.generation + 1
              ELSE ${FINANCIAL_IDENTITY_TABLE}.generation
            END,
            email_address = EXCLUDED.email_address,
            updated_at = CASE
              WHEN ${FINANCIAL_IDENTITY_TABLE}.email_address IS DISTINCT FROM EXCLUDED.email_address
              THEN NOW()
              ELSE ${FINANCIAL_IDENTITY_TABLE}.updated_at
            END
    )
    SELECT * FROM directory_entry`,
    [
      account_id,
      email,
      current.display_name ?? null,
      null,
      null,
      normalizedHomeBayId(current.home_bay_id ?? ""),
    ],
  );
  if (!rows[0]) {
    throw new Error(`account ${account_id} not found`);
  }
  return canonicalDirectoryEntry(rows[0]);
}

export async function updateClusterAccountEmailAddressVerifiedDirect({
  account_id,
  email_address,
  email_address_verified,
}: {
  account_id: string;
  email_address: string;
  email_address_verified: boolean;
}): Promise<AccountDirectoryEntry> {
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  const email = normalizedEmail(email_address);
  if (!isValidEmailAddress(email)) {
    throw new Error("email address is not valid");
  }
  await ensureClusterAccountDirectorySchema();
  const { rows } = await getPool().query(
    `UPDATE ${TABLE}
        SET email_address_verified=$2
      WHERE account_id=$1
        AND email_address=$3
        AND provisioned=TRUE
      RETURNING account_id, display_name, first_name, last_name, email_address, home_bay_id,
                created, last_active, banned, email_address_verified`,
    [account_id, !!email_address_verified, email],
  );
  if (!rows[0]) {
    throw new Error(`account ${account_id} not found`);
  }
  return canonicalDirectoryEntry(rows[0]);
}

export async function getFinancialApprovalIdentityDirect({
  account_id,
  email_address,
}: {
  account_id: string;
  email_address: string;
}): Promise<{ email_address: string; generation: number }> {
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  const email = normalizedEmail(email_address);
  if (!isValidEmailAddress(email)) {
    throw new Error("email address is not valid");
  }
  await ensureClusterAccountDirectorySchema();
  const inserted = await getPool().query<{
    email_address: string;
    generation: string | number;
  }>(
    `INSERT INTO ${FINANCIAL_IDENTITY_TABLE} (account_id, email_address)
     SELECT $1, $2
      WHERE EXISTS (
        SELECT 1 FROM ${TABLE}
         WHERE account_id=$1 AND email_address=$2 AND provisioned=TRUE
        UNION ALL
        SELECT 1 FROM accounts
         WHERE account_id=$1 AND email_address=$2 AND deleted IS NOT TRUE
           AND COALESCE(NULLIF(BTRIM(home_bay_id), ''), $3::TEXT)=$3::TEXT
           AND NOT EXISTS (
             SELECT 1 FROM ${TABLE}
              WHERE account_id=$1 AND provisioned=TRUE
           )
      )
     ON CONFLICT (account_id) DO NOTHING
     RETURNING email_address, generation`,
    [account_id, email, getConfiguredBayId()],
  );
  const row =
    inserted.rows[0] ??
    (
      await getPool().query<{
        email_address: string;
        generation: string | number;
      }>(
        `SELECT email_address, generation
           FROM ${FINANCIAL_IDENTITY_TABLE}
          WHERE account_id=$1 AND email_address=$2`,
        [account_id, email],
      )
    ).rows[0];
  const generation = Number(row?.generation);
  if (row?.email_address !== email || !Number.isSafeInteger(generation)) {
    throw new Error("financial approval identity changed");
  }
  return { email_address: email, generation };
}

export async function updateClusterAccountBannedDirect({
  account_id,
  banned,
}: {
  account_id: string;
  banned: boolean;
}): Promise<AccountDirectoryEntry> {
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  const current = await getClusterAccountByIdDirect(account_id);
  if (!current?.account_id) {
    throw new Error(`account ${account_id} not found`);
  }
  if (!current.email_address) {
    throw new Error(`account ${account_id} has no email address`);
  }
  await ensureClusterAccountDirectorySchema();
  const { rows } = await getPool().query(
    `INSERT INTO ${TABLE}
       (account_id, email_address, display_name, first_name, last_name, home_bay_id, banned, provisioned)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, TRUE)
     ON CONFLICT (account_id) DO UPDATE
        SET banned=EXCLUDED.banned,
            provisioned=TRUE
     RETURNING account_id, display_name, first_name, last_name, email_address, home_bay_id,
               created, last_active, banned, email_address_verified`,
    [
      account_id,
      normalizedEmail(current.email_address),
      current.display_name ?? null,
      null,
      null,
      normalizedHomeBayId(current.home_bay_id ?? ""),
      !!banned,
    ],
  );
  if (!rows[0]) {
    throw new Error(`account ${account_id} not found`);
  }
  return canonicalDirectoryEntry(rows[0]);
}

export async function touchClusterAccountDirectoryEntryDirect(
  account_id: string,
): Promise<void> {
  if (!isValidUUID(account_id)) {
    return;
  }
  await ensureClusterAccountDirectorySchema();
  await getPool().query(
    `UPDATE ${TABLE}
        SET last_active=NOW()
      WHERE account_id=$1
        AND provisioned=TRUE`,
    [account_id],
  );
}

export async function upsertClusterAccountApiKeyDirectoryEntryDirect({
  key_id,
  account_id,
  home_bay_id,
  hash,
  capabilities,
  allowed_project_ids,
  scope,
  scope_revision,
  expire,
  last_active,
}: {
  key_id: string;
  account_id: string;
  home_bay_id: string;
  hash: string;
  capabilities?: string[];
  allowed_project_ids?: string[];
  scope?: import("@cocalc/util/db-schema/api-keys").ApiKeyScope | null;
  scope_revision?: number;
  expire?: number | null;
  last_active?: number | null;
}): Promise<void> {
  const normalizedKeyId = `${key_id ?? ""}`.trim();
  if (!normalizedKeyId) {
    throw new Error("key_id must be specified");
  }
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  if (!hash?.trim()) {
    throw new Error("hash must be specified");
  }
  await ensureClusterAccountApiKeyDirectorySchema();
  await getPool().query(
    `INSERT INTO ${API_KEY_TABLE}
       (key_id, account_id, home_bay_id, hash, capabilities, allowed_project_ids, scope, scope_revision, expire, last_active)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (key_id) DO UPDATE SET
       account_id=EXCLUDED.account_id,
       home_bay_id=EXCLUDED.home_bay_id,
       hash=EXCLUDED.hash,
       capabilities=EXCLUDED.capabilities,
       allowed_project_ids=EXCLUDED.allowed_project_ids,
       scope=EXCLUDED.scope,
       scope_revision=EXCLUDED.scope_revision,
       expire=EXCLUDED.expire,
       last_active=EXCLUDED.last_active
     WHERE ${API_KEY_TABLE}.revoked_at IS NULL
       AND ${API_KEY_TABLE}.scope_revision <= EXCLUDED.scope_revision`,
    [
      normalizedKeyId,
      account_id,
      normalizedHomeBayId(home_bay_id),
      hash,
      capabilities ?? [],
      allowed_project_ids ?? [],
      scope == null ? null : JSON.stringify(scope),
      scope_revision ?? 1,
      expire == null ? null : new Date(expire),
      last_active == null ? null : new Date(last_active),
    ],
  );
}

export async function deleteClusterAccountApiKeyDirectoryEntryDirect(
  key_id: string,
  owner?: { account_id: string; home_bay_id: string },
): Promise<void> {
  const normalized = `${key_id ?? ""}`.trim();
  if (!normalized) {
    return;
  }
  await ensureClusterAccountApiKeyDirectorySchema();
  if (owner) {
    if (!isValidUUID(owner.account_id) || !owner.home_bay_id?.trim()) {
      throw new Error("valid account_id and home_bay_id are required");
    }
    const { rowCount } = await getPool().query(
      `INSERT INTO ${API_KEY_TABLE}
         (key_id,account_id,home_bay_id,hash,revoked_at)
       VALUES($1,$2,$3,'',NOW())
       ON CONFLICT (key_id) DO UPDATE SET
         revoked_at=COALESCE(${API_KEY_TABLE}.revoked_at,NOW()),
         hash='',capabilities='{}'::TEXT[],
         allowed_project_ids='{}'::UUID[],scope=NULL,
         scope_revision=${API_KEY_TABLE}.scope_revision+
           CASE WHEN ${API_KEY_TABLE}.revoked_at IS NULL THEN 1 ELSE 0 END
       WHERE ${API_KEY_TABLE}.account_id=EXCLUDED.account_id`,
      [normalized, owner.account_id, owner.home_bay_id.trim()],
    );
    if (rowCount !== 1) {
      throw new Error("API key directory owner mismatch");
    }
    return;
  }
  await getPool().query(
    `UPDATE ${API_KEY_TABLE}
        SET revoked_at=NOW(), hash='', capabilities='{}'::TEXT[],
            allowed_project_ids='{}'::UUID[], scope=NULL,
            scope_revision=scope_revision+1
      WHERE key_id=$1 AND revoked_at IS NULL`,
    [normalized],
  );
}

export async function updateClusterAccountApiKeysHomeBayDirect({
  account_id,
  home_bay_id,
}: {
  account_id: string;
  home_bay_id: string;
}): Promise<void> {
  if (!isValidUUID(account_id)) {
    throw new Error("account_id must be a valid uuid");
  }
  await ensureClusterAccountApiKeyDirectorySchema();
  await getPool().query(
    `UPDATE ${API_KEY_TABLE}
        SET home_bay_id=$2
      WHERE account_id=$1`,
    [account_id, normalizedHomeBayId(home_bay_id)],
  );
}

export async function touchClusterAccountApiKeyDirectoryEntryDirect(
  key_id: string,
): Promise<void> {
  const normalized = `${key_id ?? ""}`.trim();
  if (!normalized) {
    return;
  }
  await ensureClusterAccountApiKeyDirectorySchema();
  await getPool().query(
    `UPDATE ${API_KEY_TABLE}
        SET last_active=NOW()
      WHERE key_id=$1`,
    [normalized],
  );
}

export async function deleteClusterAccountDirectoryEntry(
  account_id: string,
): Promise<void> {
  if (!isValidUUID(account_id)) {
    return;
  }
  await ensureClusterAccountDirectorySchema();
  await getPool().query(`DELETE FROM ${TABLE} WHERE account_id=$1`, [
    account_id,
  ]);
}

export async function logClusterDirectoryDebugCount(): Promise<void> {
  try {
    await ensureClusterAccountDirectorySchema();
    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ${TABLE} WHERE provisioned=TRUE`,
    );
    logger.debug("cluster account directory rows", rows[0]?.count ?? "0");
  } catch {
    // best effort only
  }
}
