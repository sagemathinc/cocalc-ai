import { Table } from "./types";
import { CREATED_BY, ID } from "./crm";

export type Action = "get" | "delete" | "create" | "edit";

export const API_KEY_CAPABILITIES = [
  "account:read",
  "api-key:revoke:request",
  "notifications:manage",
  "usage:read",
  "ai-subscriptions:read",
  "memory:manage",
  "project:create",
  "project:list",
  "project:read",
  "project:write",
  "file:read",
  "file:write",
  "project:exec",
  "codex:run",
  // Read-only host inventory for monitoring (a key of its own: see
  // HOST_MONITORING_API_KEY_CAPABILITY in util/api-key-scope).
  "hosts:read-admin-view",
] as const;

export type ApiKeyCapability = (typeof API_KEY_CAPABILITIES)[number];

export interface ApiKeyProjectGrant {
  project_id: string;
  capabilities: ApiKeyCapability[];
  viewer_read_roots?: string[];
}

export interface ApiKeyScope {
  version: 1;
  account: ApiKeyCapability[];
  projects: ApiKeyProjectGrant[];
  all_projects?: Omit<ApiKeyProjectGrant, "project_id">;
}

export interface ApiKey {
  id: number;
  key_id?: string;
  account_id: string;
  created: Date;
  hash?: string; // usually NOT available
  trunc: string;
  expire?: Date | null;
  name: string;
  capabilities: ApiKeyCapability[];
  allowed_project_ids: string[];
  scope?: ApiKeyScope;
  scope_revision?: number;
  last_active?: Date;
  secret?: string; // only when initially creating the key (and never in database)
}

Table({
  name: "api_keys",
  fields: {
    api_search_next_ms: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Internal per-key search admission virtual arrival time, preserved on account rehome.",
    },
    id: ID,
    account_id: CREATED_BY, // who made this api key
    expire: {
      type: "timestamp",
      desc: "When this api key expires and is automatically deleted.",
    },
    created: {
      type: "timestamp",
      desc: "When this api key was created.",
    },
    hash: {
      type: "string",
      pg_type: "VARCHAR(173)",
      desc: "Hash of the api key. This is the same hash as for user passwords, which is 1000 iterations of sha512 with salt of length 32.",
    },
    key_id: {
      type: "string",
      pg_type: "VARCHAR(64)",
      desc: "Random non-sequential lookup id embedded in v2 API keys.",
    },
    name: {
      type: "string",
      pg_type: "VARCHAR(128)",
      desc: "user defined name of this key",
    },
    trunc: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Truncated version of the actual api key, suitable for display to remind user which key it is.",
    },
    capabilities: {
      type: "array",
      pg_type: "TEXT[]",
      not_null: true,
      pg_default: "'{}'::text[]",
      pg_null_backfill: "'{}'::text[]",
      desc: "Explicit allow-list of capabilities granted to this API key.",
    },
    allowed_project_ids: {
      type: "array",
      pg_type: "UUID[]",
      not_null: true,
      pg_default: "'{}'::uuid[]",
      pg_null_backfill: "'{}'::uuid[]",
      desc: "Explicit allow-list of project IDs this API key can access for project-scoped capabilities.",
    },
    scope: {
      type: "map",
      pg_type: "JSONB",
      desc: "Versioned per-project privileges for new scoped API keys.",
    },
    scope_revision: {
      type: "integer",
      not_null: true,
      pg_default: "1",
      pg_null_backfill: "1",
      desc: "Monotonically increasing revision invalidating derived credentials.",
    },
    issuance_sequence: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Account-home delegation issuance sequence, preserved on renewal and account migration. Historical null values mean zero.",
    },
    last_active: {
      type: "timestamp",
      desc: "When this api key was last used.",
    },
  },
  rules: {
    primary_key: "id",
    pg_indexes: [
      "((created IS NOT NULL))",
      "((account_id IS NOT NULL))",
      "USING GIN (capabilities)",
      "USING GIN (allowed_project_ids)",
    ],
    pg_unique_indexes: ["key_id"],
  },
});
