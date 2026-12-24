/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Server-only: what this bay found when it last read each bucket for managed VM
// cloud /home from Cloudflare (server/compute/cloud-home/buckets.ts). A cache:
// the next check writes it again. In development: nothing runs the check yet.
Table({
  name: "compute_cloud_volume_buckets",
  rules: {
    primary_key: "bucket",
  },
  fields: {
    bucket: { type: "string", desc: "Bucket name in R2." },
    account_id: {
      type: "string",
      desc: "The Cloudflare account it was checked in: the result counts only for that one.",
    },
    region: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "The location it was checked for (wnam, enam, weur, eeur, apac, oc): the result counts only for that one.",
    },
    problems: {
      type: "map",
      desc: "JSON list of what was wrong with it; empty if it is as required.",
    },
    checked_at: {
      type: "timestamp",
      desc: "When it was last read. The result expires: see BUCKET_CHECK_MAX_AGE_MS.",
    },
  },
});
