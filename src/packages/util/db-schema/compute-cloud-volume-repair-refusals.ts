/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Counters that bound the audit rows written for refused cloud /home repair
// calls (server/compute/cloud-home/repair-refusals.ts). Kept in the
// database, so a hub restart loses no count. Ids only: an actor key (an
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
    alerted_day: {
      type: "string",
      pg_type: "VARCHAR(10)",
      desc: "The UTC day (YYYY-MM-DD) admins were alerted about this actor, if any.",
    },
  },
  rules: {
    primary_key: ["actor_key", "hour_start"],
    pg_indexes: ["hour_start"],
  },
});
