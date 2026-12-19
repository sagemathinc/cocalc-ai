/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Counters that bound the audit rows written for refused cloud /home repair
// calls (server/compute/cloud-home/repair-refusals.ts). Kept in the
// database. Ids only: an actor key (an
// account id, or "invalid"), a fixed refusal code, and up to 10 validated
// (bay, volume) samples.

Table({
  name: "compute_cloud_volume_repair_refusal_counters",
  fields: {
    actor_key: {
      type: "string",
      pg_type: "VARCHAR(40)",
      desc: "The refused caller's account id, or 'invalid'.",
    },
    code: {
      type: "string",
      pg_type: "VARCHAR(32)",
      desc: "The refusal code.",
    },
    window_start: {
      type: "timestamp",
      not_null: true,
      desc: "The start of the current one-minute window (its first refusal was written in full).",
    },
    suppressed_count: {
      type: "integer",
      not_null: true,
      pg_default: "0",
      desc: "Refusals in this window after the first (counted, not written).",
    },
    samples: {
      type: "array",
      pg_type: "JSONB",
      desc: "Up to 10 distinct refused targets in this window: [{bay_id, volume_id}] (validated ids or 'invalid').",
    },
    overflow: {
      type: "boolean",
      not_null: true,
      pg_default: "false",
      desc: "A distinct target beyond the 10 samples was refused in this window.",
    },
    flush_retried: {
      type: "boolean",
      not_null: true,
      pg_default: "false",
      desc: "Some of this window's count was written by a retry, after a failed write.",
    },
    closed: {
      type: "boolean",
      not_null: true,
      pg_default: "false",
      desc: "This window's summary was written by the sweep (a later retry for it writes a late row).",
    },
  },
  rules: {
    primary_key: ["actor_key", "code"],
    pg_indexes: ["window_start"],
  },
});

Table({
  name: "compute_cloud_volume_repair_probe_counters",
  fields: {
    actor_key: {
      type: "string",
      pg_type: "VARCHAR(40)",
      desc: "The refused caller's account id, or 'invalid'.",
    },
    hour_start: {
      type: "timestamp",
      desc: "The hour counted.",
    },
    refusals: {
      type: "integer",
      not_null: true,
      pg_default: "0",
      desc: "Refused repair calls by this actor in this hour.",
    },
    samples: {
      type: "array",
      pg_type: "JSONB",
      desc: "Up to 10 distinct refused targets in this hour.",
    },
    overflow: {
      type: "boolean",
      not_null: true,
      pg_default: "false",
      desc: "A distinct target beyond the 10 samples was refused in this hour.",
    },
  },
  rules: {
    primary_key: ["actor_key", "hour_start"],
    pg_indexes: ["hour_start"],
  },
});

Table({
  name: "compute_cloud_volume_repair_probe_alerts",
  fields: {
    actor_key: {
      type: "string",
      pg_type: "VARCHAR(40)",
      desc: "The refused caller's account id, or 'invalid'.",
    },
    day: {
      type: "string",
      pg_type: "VARCHAR(10)",
      desc: "The UTC day (YYYY-MM-DD): one alert per actor per day.",
    },
    state: {
      type: "string",
      pg_type: "VARCHAR(16)",
      not_null: true,
      pg_check: "CHECK (state IN ('pending','delivered','admin','expired'))",
      desc: "pending (to be delivered), delivered, admin (closed without an alert: the actor is a site admin), or expired (still undelivered after 7 days: logged, then closed).",
    },
    refusals: {
      type: "integer",
      not_null: true,
      desc: "The refusals counted in the clock hour that passed the threshold.",
    },
    hour_start: { type: "timestamp", desc: "That clock hour." },
    distinct_targets_capped: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Its distinct refused targets: exact up to 10, else 'more than 10'.",
    },
    created: {
      type: "timestamp",
      not_null: true,
      pg_default: "NOW()",
      desc: "When it became due.",
    },
    attempts: {
      type: "integer",
      not_null: true,
      pg_default: "0",
      desc: "Delivery attempts that didn't deliver.",
    },
    last_error: {
      type: "string",
      desc: "Why the last attempt didn't deliver (a fixed text).",
    },
    message_id: { type: "integer", desc: "The delivered message." },
    closed_at: { type: "timestamp", desc: "When it was delivered or closed." },
  },
  rules: {
    primary_key: ["actor_key", "day"],
    pg_indexes: ["state"],
  },
});

Table({
  name: "compute_cloud_volume_repair_refusal_receipts",
  fields: {
    batch_id: {
      type: "uuid",
      desc: "A batch of refusals written by one hub (the same id on every retry).",
    },
    actor_key: {
      type: "string",
      pg_type: "VARCHAR(40)",
      desc: "The batch's actor: an account id, or 'invalid'.",
    },
    created: {
      type: "timestamp",
      not_null: true,
      pg_default: "NOW()",
      desc: "When the batch was written (in the same transaction as its counts).",
    },
  },
  rules: {
    primary_key: "batch_id",
    pg_indexes: ["created"],
  },
});
