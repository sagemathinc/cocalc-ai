/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// The meter for cloud /home storage (server/compute/cloud-home/meter.ts
// and storage.ts; see docs: The storage meter): one row per volume per UTC
// day it stored anything, history included: the day's largest size and its
// closing size, from every change (saves, retention runs, the daily
// measurement of its objects in R2) and the previous day's closing size.
// Storage is billed per GB-month on these daily maxima. Lives on the
// volume's owning bay. Retention: rows are billing records; they are kept
// after the volume is deleted, until they are invoiced and the invoice's
// retention allows (the charging work removes them; nothing does yet).
Table({
  name: "compute_cloud_volume_storage_days",
  rules: {
    primary_key: ["volume_id", "day"],
  },
  fields: {
    volume_id: { type: "uuid", desc: "The cloud /home volume." },
    day: { type: "string", pg_type: "DATE", desc: "The day (UTC)." },
    owner_account_id: {
      type: "uuid",
      desc: "The volume's owner on that day.",
    },
    vm_id: {
      type: "uuid",
      desc: "The VM it belonged to (null: unknown).",
    },
    max_bytes: {
      type: "number",
      pg_type: "BIGINT",
      desc: "The largest stored size seen that day (measured, or estimated from saves).",
    },
    closing_bytes: {
      type: "number",
      pg_type: "BIGINT",
      desc: "The size at the end of the day (the last event's): the next day starts from it, and days without an event get it.",
    },
    kept: {
      type: "boolean",
      desc: "The volume was kept (detached from its deleted VM) at some point that day: charging tells owner-paid kept days from days with its VM by this.",
    },
    measured_bytes: {
      type: "number",
      pg_type: "BIGINT",
      desc: "The last measured size that day (listing its objects in R2), if measured.",
    },
    updated_at: { type: "timestamp", desc: "Last change." },
  },
});

// Saves and retention runs in progress on a volume (meter.ts): a storage
// measurement isn't started while one is registered, and is rejected if one
// ran while it listed R2. A row expires (`until`) if its process died.
Table({
  name: "compute_cloud_volume_meter_writers",
  rules: {
    primary_key: ["volume_id", "writer_id"],
    pg_indexes: ["until"],
  },
  fields: {
    volume_id: { type: "uuid", desc: "The cloud /home volume." },
    writer_id: { type: "uuid", desc: "This save or retention run." },
    kind: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "push or retention.",
    },
    started_at: { type: "timestamp", desc: "When it started." },
    until: {
      type: "timestamp",
      desc: "When it is ignored if it hasn't ended (its process died).",
    },
  },
});
