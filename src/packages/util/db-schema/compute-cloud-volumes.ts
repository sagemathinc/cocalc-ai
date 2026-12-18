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
    pg_indexes: [
      "owner_account_id",
      "owning_bay_id",
      "state",
      "detached_from_vm_id",
      "retention_next_at",
      "expires_at",
    ],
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
      desc: "The managed VM (compute_vms.id) the volume belongs to; null once detached (its VM was deleted and the owner kept the volume, or it is being deleted).",
    },
    detached_from_vm_id: {
      type: "uuid",
      desc: "The VM the volume belonged to before it was detached.",
    },
    detached_at: { type: "timestamp" },
    expires_at: {
      type: "timestamp",
      desc: "Legacy: kept volumes no longer expire (see docs: Deletion); always NULL now (an older value is cleared).",
    },
    kept_by: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Why the volume is kept: owner (the owner chose Keep when deleting the VM) or system (the system deleted the VM: expired lease, billing).",
    },
    kept_at: {
      type: "timestamp",
      desc: "When the volume was kept: detached from its deleted VM and not being deleted (the owner chose Keep, or the system deleted the VM). The storage meter marks the days from then as kept (billed to the owner).",
    },
    kept_reminded_at: {
      type: "timestamp",
      desc: "When the owner was last reminded that this kept volume is still stored (and billed): kept volumes are never deleted automatically.",
    },
    kept_remind_next_at: {
      type: "timestamp",
      desc: "After a reminder failed to be delivered: when it is tried again (backing off, so other volumes' reminders aren't held up).",
    },
    kept_remind_failures: {
      type: "integer",
      desc: "Reminder delivery failures in a row (for the backoff).",
    },
    expiry_notified_days: {
      type: "integer",
      desc: "Legacy: the last expiry notice for expires_at (kept volumes no longer expire); always NULL now.",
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
    bucket: {
      type: "string",
      desc: "R2 bucket holding the volume, recorded when the volume is created and used for every start, save, restore and delete (never re-derived from settings or the VM's region).",
    },
    region: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "R2 region of the bucket (wnam, enam, weur, eeur, apac, oc), fixed when the volume is created. Null for volumes from before per-region buckets.",
    },
    password_encrypted: {
      type: "string",
      desc: "The sb-cloud repository password, encrypted with the site keyring. NULL once the volume is being deleted (crypto-shredded: the repository can't be read any more).",
    },
    state: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "new (no repository yet), ready, error, or deleting (crypto-shredded; its R2 objects are being removed, then the row is).",
    },
    delete_requested_at: {
      type: "timestamp",
      desc: "When the volume's deletion was decided (and its password removed).",
    },
    delete_requested_by: {
      type: "uuid",
      desc: "The account that decided it (the owner, or an admin deleting the account).",
    },
    delete_reason: {
      type: "string",
      pg_type: "VARCHAR(32)",
      desc: "vm-delete, volume-delete, account-delete or expired (a kept volume past expires_at).",
    },
    cleanup_attempts: {
      type: "integer",
      desc: "Passes that tried to remove the volume's R2 objects.",
    },
    cleanup_next_at: {
      type: "timestamp",
      desc: "When the next pass may run (refused deletes under Object Lock are retried daily).",
    },
    cleanup_error: {
      type: "string",
      desc: "Why the last pass didn't finish (sanitized).",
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
    last_restored_instance: {
      type: "string",
      desc: "The last VM instance whose restore of this volume completed; never cleared, so a lost restored_instance is told apart from 'never restored'.",
    },
    released_instance: {
      type: "string",
      desc: "The VM instance whose copy was released at stop: saved by its final push, or discarded by the owner.",
    },
    restore_failed_instance: {
      type: "string",
      desc: "The VM instance whose restore failed; the VM is stopped and not retried until the owner starts it again.",
    },
    restore_failed_at: { type: "timestamp" },
    restore_failures: {
      type: "integer",
      desc: "Failed restores since the last successful one.",
    },
    stop_instance: {
      type: "string",
      desc: "The VM instance whose final save (before stop) the stop_* fields describe.",
    },
    stop_requested_at: {
      type: "timestamp",
      desc: "When the final save for stop_instance was first attempted; its time budget counts from here.",
    },
    stop_attempt_at: {
      type: "timestamp",
      desc: "When the final save was last attempted.",
    },
    stop_blocked: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Why the final save waits for the owner: stale, repair, unsaved or budget (null: not waiting).",
    },
    discard_requested_at: {
      type: "timestamp",
      desc: "When the owner chose 'Stop and discard unsaved changes' for stop_instance.",
    },
    discard_requested_by: { type: "uuid" },
    push_skipped_since: {
      type: "timestamp",
      desc: "First periodic save skipped since the last save (a checkpoint was being written).",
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
    stored_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The repository's size in R2 (sb-cloud's repository_bytes after the hub's last retention run): for the storage display and billing.",
    },
    stored_bytes_at: {
      type: "timestamp",
      desc: "When stored_bytes was measured.",
    },
    pushed_bytes_since_measured: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Bytes confirmed saves added since stored_bytes was measured (all of them, if never): with stored_bytes, the hub's size estimate for the storage cap.",
    },
    meter_generation: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Storage meter: bumped by every recorded change of the stored size (a save, a retention run, a measurement); a measurement is accepted only if it didn't change while the measurement listed R2.",
    },
    measured_at: {
      type: "timestamp",
      desc: "Storage meter: when the volume's objects were last listed in R2 (measurements only; stored_bytes_at also moves with retention's size).",
    },
    measure_next_at: {
      type: "timestamp",
      desc: "Storage meter: when this volume is measured next (once each UTC day; sooner after a measurement rejected because the volume changed; backing off after failures).",
    },
    measure_claim: {
      type: "uuid",
      desc: "Storage meter: the measurement in progress (a result with another claim is dropped).",
    },
    measure_claimed_until: {
      type: "timestamp",
      desc: "Storage meter: when the measurement claim expires (another worker may then measure).",
    },
    measure_failures: {
      type: "integer",
      desc: "Storage meter: measurement failures in a row (for the backoff).",
    },
    measure_error: {
      type: "string",
      desc: "Storage meter: the last measurement failure, for ops.",
    },
    meter_pending: {
      type: "map",
      pg_type: "JSONB",
      desc: "Storage meter: day events not yet written to compute_cloud_volume_storage_days because writing them failed ({day: {max, closing, measured}}); written by the next event or the rollover.",
    },
    save_request_seq: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Owner-requested saves ('Save /home now') so far: each request gets the next number.",
    },
    save_done_seq: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The latest request a finished save covered (a save covers the requests made before it started).",
    },
    save_done_ok: {
      type: "boolean",
      desc: "Whether the save that covered save_done_seq succeeded.",
    },
    retention_next_at: {
      type: "timestamp",
      desc: "When the hub's next retention run (sb-cloud forget --prune) of this volume may start (daily after a success; sooner after a retriable failure).",
    },
    retention_running_until: {
      type: "timestamp",
      desc: "While set and in the future, a hub retention run holds this volume: the VM's saves wait (sb-cloud's push would lose its HEAD CAS to the prune, sagebrush-agent #1183). Cleared after the run; expires if the hub dies.",
    },
    retention_run_id: {
      type: "uuid",
      desc: "The claim of the retention run holding retention_running_until: only that run renews or releases the hold.",
    },
    retention_last_at: {
      type: "timestamp",
      desc: "When the last retention run succeeded.",
    },
    retention_error: {
      type: "string",
      desc: "Why the last retention run failed (a fixed class, never sb-cloud's text).",
    },
    retention_blocked: {
      type: "string",
      pg_type: "VARCHAR(32)",
      desc: "Retention stopped for this volume until an operator clears it: history-orphaned (HEAD no longer reaches most of the history; never overridden automatically).",
    },
    created_at: { type: "timestamp" },
    updated_at: { type: "timestamp" },
  },
});
