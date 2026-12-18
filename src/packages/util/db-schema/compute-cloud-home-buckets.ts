/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Server-only cache: this bay's last check of each cloud /home bucket
// (`${r2_bucket_prefix}-vmhome-${region}`), see
// server/compute/cloud-home/buckets.ts. Rebuilt by the next check; a bucket
// is usable for new volumes only while its row says the location R2 reports
// is the one requested and its configuration is exact.
Table({
  name: "compute_cloud_home_buckets",
  rules: {
    primary_key: "region",
  },
  fields: {
    region: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "R2 region (location hint) of the bucket: wnam, enam, weur, eeur, apac or oc.",
    },
    bucket: { type: "string", desc: "Bucket name." },
    location: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "The location R2 reports for the bucket (lower case).",
    },
    location_verified: {
      type: "boolean",
      desc: "R2 reports the location that was requested.",
    },
    config_ok: {
      type: "boolean",
      desc: "Lock rule on lock/ (7 days), no expiry or transition rule, an abort-multipart rule, no public access, no Sippy.",
    },
    problems: {
      type: "map",
      desc: "JSON list of what was wrong at the last check.",
    },
    checked_at: {
      type: "timestamp",
      desc: "When this bay last checked the bucket.",
    },
    verified_at: {
      type: "timestamp",
      desc: "The last check that found this bucket (same name and account) usable.",
    },
    account_id: {
      type: "string",
      desc: "The Cloudflare account the bucket was checked in: a result counts only for that account.",
    },
  },
});
