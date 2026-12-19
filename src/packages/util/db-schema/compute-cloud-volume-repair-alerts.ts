/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Admin alerts and owner notices about a cloud /home repair hold, once per
// hold episode and kind, delivered by a sweep that locks each row while it
// sends and retries (with backoff) until delivered (server/compute/cloud-home/
// repair-alerts.ts). Ids and timestamps only: no owner names, paths or
// error text.
Table({
  name: "compute_cloud_volume_repair_alerts",
  fields: {
    id: { type: "uuid", desc: "Row id." },
    episode_id: {
      type: "uuid",
      not_null: true,
      desc: "The hold episode (compute_cloud_volumes.repair_episode_id).",
    },
    volume_id: { type: "uuid", not_null: true, desc: "The held volume." },
    vm_id: { type: "uuid", desc: "Its VM when the hold began." },
    kind: {
      type: "string",
      pg_type: "VARCHAR(16)",
      not_null: true,
      pg_check: "CHECK (kind IN ('initial','age24h','cleared'))",
      desc: "initial (the hold began), age24h (still held after 24 hours) or cleared (an owner notice after the repair).",
    },
    created: {
      type: "timestamp",
      not_null: true,
      pg_default: "NOW()",
      desc: "When the row was made.",
    },
    next_attempt_at: {
      type: "timestamp",
      desc: "After a failed delivery: not retried before this (backoff).",
    },
    attempts: {
      type: "integer",
      not_null: true,
      pg_default: "0",
      desc: "Delivery attempts so far.",
    },
    delivered_at: { type: "timestamp", desc: "When delivery was confirmed." },
    message_id: { type: "integer", desc: "The delivered message's id." },
    superseded_at: {
      type: "timestamp",
      desc: "Not to be sent any more (the hold ended or a new one began first).",
    },
    last_error: {
      type: "string",
      desc: "The last delivery failure (fixed text), for ops.",
    },
  },
  rules: {
    primary_key: "id",
    pg_indexes: ["volume_id", "delivered_at"],
    pg_unique_indexes: ["episode_id, kind"],
  },
});
