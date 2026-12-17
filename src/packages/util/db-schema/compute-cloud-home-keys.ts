/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Server-only: the bay's own keys for managed VM cloud /home, generated
// once by the hub and never given to a VM (e.g. "retention", the key
// sb-cloud signs the tombstones of the hub's retention runs with).
Table({
  name: "compute_cloud_home_keys",
  rules: {
    primary_key: "name",
  },
  fields: {
    name: {
      type: "string",
      pg_type: "VARCHAR(64)",
      desc: "What the key is for (e.g. retention).",
    },
    key_encrypted: {
      type: "string",
      desc: "The key, encrypted with the site master keyring (AAD compute-cloud-home-key:<name>).",
    },
    created_at: { type: "timestamp" },
  },
});
