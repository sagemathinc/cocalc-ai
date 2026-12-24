/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// The storage meter of managed VMs' cloud /home volumes
// (server/compute/cloud-home/storage-meter.ts), on the bay that owns the volume. One
// row per volume and UTC day, written on the day before. Rows are never changed, and
// they stay when the volume is gone: they say what was billed, and why. A day
// without a row isn't billed.
Table({
  name: "compute_cloud_volume_storage_days",
  rules: {
    primary_key: ["volume_id", "day"],
    pg_indexes: ["owner_account_id"],
  },
  fields: {
    volume_id: { type: "uuid", desc: "compute_cloud_volumes.id" },
    day: {
      type: "string",
      pg_type: "DATE",
      desc: "The day that is billed (UTC).",
    },
    owner_account_id: { type: "uuid", desc: "The volume's owner." },
    measured_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      not_null: true,
      desc: "The size of all its objects in R2 on the day before: compressed and encrypted, with its history.",
    },
    measured_at: { type: "timestamp", not_null: true },
    billed_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      not_null: true,
      desc: "The size that is billed: at most measured_bytes (cloud-home/storage-rule.ts). Whether the volume is charged at all is decided later (storage-billing.ts).",
    },
    usd_per_gb_month: {
      type: "string",
      pg_type: "NUMERIC(20,10)",
      not_null: true,
      desc: "The price of the day: the site setting when it was measured.",
    },
  },
});
