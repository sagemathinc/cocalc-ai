/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// An admin's dry run of a cloud /home volume's HEAD repair (sb-cloud
// repair-head without --apply), run as compute work on the volume's VM
// (server/compute/cloud-home/repair-plan.ts). Only allowlisted, validated
// fields of sb-cloud's --json summary are kept: never its output, paths,
// credentials or file names. head_validator is opaque and kept on the
// server only.
Table({
  name: "compute_cloud_volume_repair_plans",
  fields: {
    id: { type: "uuid", desc: "The plan id (also the operation id)." },
    volume_id: { type: "uuid", not_null: true, desc: "The volume." },
    vm_id: { type: "uuid", not_null: true, desc: "Its VM at the request." },
    owning_bay_id: {
      type: "string",
      not_null: true,
      desc: "The bay that owns the volume (and ran the plan).",
    },
    actor_account_id: {
      type: "uuid",
      not_null: true,
      desc: "The admin who asked for it.",
    },
    mode: {
      type: "string",
      pg_type: "VARCHAR(16)",
      not_null: true,
      pg_check: "CHECK (mode IN ('plan'))",
      desc: "Only 'plan' (a dry run): applying a plan isn't available yet.",
    },
    state: {
      type: "string",
      pg_type: "VARCHAR(16)",
      not_null: true,
      pg_check: "CHECK (state IN ('queued','running','done'))",
      desc: "queued, running or done.",
    },
    outcome: {
      type: "string",
      pg_type: "VARCHAR(32)",
      desc: "When done: ok, nothing-to-repair, unverified (verified other than against the saved copy's own index list), ambiguous, verify-failed, refused or error.",
    },
    repair_revision: {
      type: "integer",
      pg_type: "BIGINT",
      not_null: true,
      desc: "The volume's repair_revision when the plan was requested.",
    },
    repair_episode_id: {
      type: "uuid",
      not_null: true,
      desc: "The volume's repair hold episode when the plan was requested (a plan is only for a held volume, and only for this hold).",
    },
    instance_generation: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The VM's instance generation when the plan was requested.",
    },
    head_found: {
      type: "map",
      pg_type: "JSONB",
      desc: "HEAD as found: {state, snapshot?, generation?} (validated).",
    },
    head_validator: {
      type: "string",
      desc: "HEAD's exact object validator from the dry run (an opaque ETag, or 'absent'), when the pinned sb-cloud reports one: for a later conditional apply. Kept on the server only: never in a response.",
    },
    verify: {
      type: "string",
      pg_type: "VARCHAR(8)",
      desc: "How the dry run verified its candidates: full (every object read and checked).",
    },
    chosen: {
      type: "map",
      pg_type: "JSONB",
      desc: "The snapshot the dry run chose: {snapshot_id (64 hex), time}.",
    },
    candidates: {
      type: "array",
      pg_type: "JSONB",
      desc: "When ambiguous: every candidate, [{snapshot_id, time}].",
    },
    would_set: {
      type: "map",
      pg_type: "JSONB",
      desc: "The HEAD an apply would write: {snapshot_id, generation}.",
    },
    error: {
      type: "string",
      desc: "A fixed or sanitized error (at most 300 characters).",
    },
    created: {
      type: "timestamp",
      not_null: true,
      pg_default: "NOW()",
      desc: "When it was requested.",
    },
    started_at: { type: "timestamp", desc: "When its run started." },
    finished_at: { type: "timestamp", desc: "When it was done." },
    expires: {
      type: "timestamp",
      desc: "A done plan is current until then (15 minutes).",
    },
  },
  rules: {
    primary_key: "id",
    pg_indexes: ["volume_id", "created"],
  },
});
