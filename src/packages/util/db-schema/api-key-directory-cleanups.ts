/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Cluster directory removals of API keys that ended (e.g. a host monitoring
// key's deletion), queued in the deleting transaction and run after it; a
// failed removal stays here and is retried (server/api/monitoring-key-end.ts).
Table({
  name: "api_key_directory_cleanups",
  fields: {
    key_id: {
      type: "string",
      desc: "The ended key's lookup id (its row is gone).",
    },
    account_id: { type: "uuid", not_null: true, desc: "The key's owner." },
    home_bay_id: {
      type: "string",
      not_null: true,
      desc: "The owner's home bay.",
    },
    created: {
      type: "timestamp",
      not_null: true,
      pg_default: "NOW()",
      desc: "When the removal was queued.",
    },
    attempts: {
      type: "integer",
      not_null: true,
      pg_default: "0",
      desc: "Failed removal attempts so far.",
    },
    last_error: { type: "string", desc: "The last failure, for ops." },
  },
  rules: {
    primary_key: "key_id",
    pg_indexes: ["attempts", "created"],
  },
});
