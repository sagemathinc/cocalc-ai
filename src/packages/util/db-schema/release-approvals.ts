/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Seed-global: one site-wide authority creates and consumes release approvals,
// so an approval can be used at most once across all bays. Accounts may live
// on another bay, so there is no local FK.
Table({
  name: "release_approvals",
  rules: {
    primary_key: "approval_id",
    pg_indexes: ["created", "expires"],
  },
  fields: {
    approval_id: { type: "uuid", not_null: true },
    binding_sha256: {
      type: "string",
      not_null: true,
      pg_check: "CHECK (binding_sha256 ~ '^[0-9a-f]{64}$')",
    },
    binding: { type: "map", not_null: true },
    reason: { type: "string", not_null: true },
    created_by: { type: "uuid", not_null: true },
    consumer_account_id: { type: "uuid", not_null: true },
    created: { type: "timestamp", not_null: true, pg_default: "now()" },
    expires: { type: "timestamp", not_null: true },
    consumed_at: { type: "timestamp" },
    consumed_by: { type: "uuid" },
    revoked_at: { type: "timestamp" },
    revoked_by: { type: "uuid" },
    revoke_reason: { type: "string" },
  },
});

// Append-only audit of every create, consume, rejected consume and revoke,
// written in the same transaction as the change it records.
Table({
  name: "release_approval_events",
  rules: {
    primary_key: "id",
    pg_indexes: ["approval_id", "created"],
  },
  fields: {
    id: { type: "uuid", not_null: true },
    approval_id: { type: "uuid", not_null: true },
    event: {
      type: "string",
      not_null: true,
      pg_check:
        "CHECK (event IN ('created','consumed','consume_rejected','revoked'))",
    },
    actor_account_id: { type: "uuid", not_null: true },
    detail: { type: "map" },
    created: { type: "timestamp", not_null: true, pg_default: "now()" },
  },
});
