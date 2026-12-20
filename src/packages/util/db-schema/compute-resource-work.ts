/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

Table({
  name: "compute_resource_work",
  rules: {
    primary_key: "id",
    pg_indexes: ["resource_id", "state", "not_before", "locked_at"],
    pg_custom_indexes: [
      {
        // at most one active stop for an expired deletion deadline per VM
        // (two concurrent sweeps can't both queue one; see
        // enqueueExpiredComputeVms in server/compute/db.ts)
        name: "compute_resource_work_one_active_expiry_stop",
        query:
          "(resource_id) WHERE action='stop' AND state IN ('queued','in_progress') AND (idempotency_key LIKE 'lease-expired-stop:%' OR idempotency_key LIKE 'lease-expired-stop-retry:%')",
        unique: true,
      },
      {
        // one carrier per volume of a provider sighting not yet recorded
        // (upsertProviderSightingWork in server/compute/db.ts)
        name: "compute_resource_work_one_sighting_carrier",
        query: "(resource_id) WHERE action='record_provider_sighting'",
        unique: true,
      },
    ],
  },
  fields: {
    id: { type: "uuid", desc: "Durable work identifier." },
    queue_order: {
      type: "integer",
      pg_type: "BIGSERIAL",
      unique: true,
      noCoerce: true,
      desc: "Database-assigned FIFO order for durable work.",
    },
    resource_kind: { type: "string", desc: "vm or volume." },
    resource_id: { type: "uuid", desc: "Logical resource identifier." },
    action: { type: "string", desc: "Idempotent provider action." },
    idempotency_key: { type: "string", desc: "Mutation idempotency key." },
    payload: { type: "map", desc: "Non-secret work parameters." },
    state: { type: "string", desc: "queued, in_progress, done, or failed." },
    attempt: { type: "number", desc: "Execution attempt count." },
    not_before: { type: "timestamp", desc: "Earliest execution time." },
    locked_by: { type: "string", desc: "Worker lease owner." },
    locked_at: { type: "timestamp", desc: "Worker lease refresh time." },
    provider_operation_id: {
      type: "string",
      desc: "Provider operation identity when available.",
    },
    error: { type: "string", desc: "Latest bounded execution error." },
    created_at: { type: "timestamp", desc: "Work creation time." },
    updated_at: { type: "timestamp", desc: "Last work state update." },
  },
});
