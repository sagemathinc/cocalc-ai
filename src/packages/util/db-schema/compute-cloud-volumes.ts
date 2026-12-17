/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Server-only: a managed VM's cloud /home volumes (sb-cloud repositories in
// R2). See docs/managed-vm-cloud-home.md. Never exposed through user
// queries; the password is encrypted with the site keyring and bound to its
// row (AAD sb-cloud-volume:v1:<id>:<role>:<owning_bay_id>).
Table({
  name: "compute_cloud_volumes",
  rules: {
    primary_key: "id",
    pg_indexes: ["owner_account_id", "owning_bay_id", "state"],
    // one volume per role per VM (NULL vm_id rows are detached volumes)
    pg_unique_indexes: ["vm_id, role"],
  },
  fields: {
    id: {
      type: "uuid",
      desc: "Volume id; also its sb-cloud name in R2 (vols/<id>/, lock/vols/<id>/).",
    },
    vm_id: {
      type: "uuid",
      desc: "The managed VM (compute_vms.id) the volume belongs to; null once detached.",
    },
    owner_account_id: { type: "uuid", desc: "Account that owns the volume." },
    owning_bay_id: {
      type: "string",
      pg_type: "VARCHAR(64)",
      desc: "The owning bay of the volume's VM (not the account's home bay), authoritative for this volume: it mints credentials, and the password's AAD binds this value.",
    },
    role: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "home (the VM user's home), ckpt (~/ckpt) or base (read-only course data).",
    },
    bucket: { type: "string", desc: "R2 bucket holding the volume." },
    password_encrypted: {
      type: "string",
      desc: "The sb-cloud repository password, encrypted with the site keyring.",
    },
    state: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "new (no repository yet), ready, or error.",
    },
    head_snapshot: {
      type: "string",
      desc: "Snapshot id of the last confirmed push (or restore).",
    },
    head_generation: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "HEAD generation of the last confirmed push; only ever increases.",
    },
    restored_instance: {
      type: "string",
      desc: "The VM instance whose restore of this volume completed; pushes are allowed only from it.",
    },
    last_restore_at: { type: "timestamp" },
    last_push_at: { type: "timestamp" },
    last_push_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Bytes the last push added.",
    },
    last_push_ms: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "How long the last successful push took, in milliseconds.",
    },
    last_push_error_at: {
      type: "timestamp",
      desc: "When a push last failed (error holds its sanitized message until a later push or restore succeeds).",
    },
    error: { type: "string", desc: "Last error, for the owner and ops." },
    created_at: { type: "timestamp" },
    updated_at: { type: "timestamp" },
  },
});
