/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Seed-global, like release approvals: one site-wide record per release, with
// its full resolved plan. The plan columns are never updated: a change is a
// new release (which may name the one it supersedes) needing a new approval.
Table({
  name: "release_records",
  rules: {
    primary_key: "number",
    pg_indexes: ["created", "approval_id"],
  },
  fields: {
    number: { type: "integer", not_null: true, pg_check: "CHECK (number > 0)" },
    title: { type: "string", not_null: true },
    site: { type: "string", not_null: true },
    action: { type: "string", not_null: true },
    plan: { type: "map", not_null: true },
    plan_sha256: {
      type: "string",
      not_null: true,
      pg_check: "CHECK (plan_sha256 ~ '^[0-9a-f]{64}$')",
    },
    commits: { type: "map", not_null: true },
    digests: { type: "map", not_null: true },
    binding_sha256: {
      type: "string",
      not_null: true,
      pg_check: "CHECK (binding_sha256 ~ '^[0-9a-f]{64}$')",
    },
    status: {
      type: "string",
      not_null: true,
      pg_check:
        "CHECK (status IN ('draft','approved','running','completed','stopped'))",
    },
    supersedes: { type: "integer" },
    approval_id: { type: "uuid" },
    created_by: { type: "uuid", not_null: true },
    created: { type: "timestamp", not_null: true, pg_default: "now()" },
  },
});

// Append-only event timeline of a release, numbered per release.
Table({
  name: "release_events",
  rules: {
    primary_key: "id",
    pg_indexes: ["created"],
    pg_custom_indexes: [
      {
        name: "release_events_number_seq",
        unique: true,
        query: "(release_number, seq)",
      },
    ],
  },
  fields: {
    id: { type: "uuid", not_null: true },
    release_number: { type: "integer", not_null: true },
    seq: { type: "integer", not_null: true },
    kind: {
      type: "string",
      not_null: true,
      pg_check:
        "CHECK (kind IN ('created','approved','run_started','step_started','step_finished','run_completed','run_stopped','verified','review_verdict','note'))",
    },
    actor_account_id: { type: "uuid", not_null: true },
    detail: { type: "map" },
    created: { type: "timestamp", not_null: true, pg_default: "now()" },
  },
});
