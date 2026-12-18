/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// The meter for cloud /home storage (server/compute/cloud-home/storage.ts):
// each volume's largest stored size on each day (UTC), history included,
// from the daily measurement of its objects in R2 and from what its saves
// added. Storage is billed per GB-month on these daily maxima ($0.05,
// William Dec 18 2026). Lives on the volume's owning bay.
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
    measured_bytes: {
      type: "number",
      pg_type: "BIGINT",
      desc: "The last measured size that day (listing its objects in R2), if measured.",
    },
    updated_at: { type: "timestamp", desc: "Last change." },
  },
});
