/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// Server-only: a managed VM's cloud /home volumes (sb-cloud repositories in
// R2). Never exposed through user queries; the password is encrypted with the
// site keyring and bound to its row (AAD
// sb-cloud-volume:v1:<id>:<role>:<owning_bay_id>).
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
      "measure_next_at",
    ],
    // one volume per role per VM (NULL vm_id rows are detached volumes)
    pg_unique_indexes: ["vm_id, role"],
    pg_constraints: [
      {
        // Deleting a volume can't be undone, so the table itself wants to know
        // who, why and when. Funding is no reason (see
        // server/compute/cloud-home/deletion-request.ts).
        // (A constraint is recognized by its name: rename it to change it.)
        name: "compute_cloud_volumes_deletion_request",
        type: "check",
        expression:
          "state <> 'deleting' OR (password_encrypted IS NULL AND delete_requested_at IS NOT NULL AND delete_reason IS NOT NULL AND delete_reason IN ('vm-delete', 'volume-delete', 'account-delete') AND (delete_requested_by IS NOT NULL OR delete_reason = 'account-delete'))",
      },
    ],
  },
  fields: {
    id: {
      type: "uuid",
      desc: "Volume id; also its sb-cloud name in R2 (vols/<id>/, lock/vols/<id>/).",
    },
    vm_id: {
      type: "uuid",
      desc: "The managed VM (compute_vms.id) the volume belongs to; null once detached (its VM is gone: the volume is kept, or being deleted).",
    },
    detached_from_vm_id: {
      type: "uuid",
      desc: "The VM the volume belonged to before it was detached.",
    },
    detached_at: { type: "timestamp" },
    owner_account_id: { type: "uuid", desc: "Account that owns the volume." },
    owning_bay_id: {
      type: "string",
      pg_type: "VARCHAR(64)",
      desc: "The owning bay of the volume's VM (not the account's home bay), authoritative for this volume: it mints credentials, and the password's AAD binds this value.",
    },
    role: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Always home (the VM user's home); any other value is refused. Kept because the password's AAD binds it.",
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
      desc: "The sb-cloud repository password, encrypted with the site keyring. NULL once the volume is being deleted: from then on the hub can't open the repository, whose R2 objects are deleted as well.",
    },
    key_file: {
      type: "string",
      desc: "Id of the sb-cloud key file the password opens (not a secret), given to every sb-cloud run so that it doesn't try the volume's key files one by one. Null: not known yet; learned from a command's output.",
    },
    state: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "new (no repository yet), ready, error, or deleting (its password is gone and its R2 objects are being removed, then the row is).",
    },
    delete_requested_at: {
      type: "timestamp",
      desc: "When the volume's deletion was decided (and its password removed).",
    },
    delete_requested_by: {
      type: "uuid",
      desc: "The account that decided it: the owner, or an admin deleting the account. Null only if the system deleted the account.",
    },
    delete_reason: {
      type: "string",
      pg_type: "VARCHAR(32)",
      desc: "vm-delete, volume-delete or account-delete.",
    },
    cleanup_attempts: {
      type: "integer",
      desc: "Tries to remove the volume's R2 objects and row, the running one included. At the limit (cloud-home/deletion.ts) they end, and an alert stays until a person sets this to 0.",
    },
    cleanup_next_at: {
      type: "timestamp",
      desc: "When the next try may start; while one runs, when its hub is taken for dead.",
    },
    cleanup_claim: {
      type: "uuid",
      desc: "The running try's own id: only that try can end itself or remove the row. Null while none runs.",
    },
    cleanup_error: {
      type: "string",
      desc: "Why the last try failed (sanitized).",
    },
    billing_state: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "null (never billed), open or closed. Set to open before the first purchase or hold for this volume is made, on whatever bay, and to closed only once all of them are: the row isn't removed while it is open (cloud-home/charge.ts).",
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
    first_saved_at: {
      type: "timestamp",
      desc: "When its first save was confirmed (or restored, if nothing had confirmed it). Never changed: until the volume has a size, how overdue that is counts from here.",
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
      desc: "The VM instance whose copy was released last: it saves no more, and its /home is given up.",
    },
    released_because: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Why released_instance was released: 'saved' by its final push, or its unsaved changes were given up: 'discarded' (the owner agreed), 'no-credit' (nobody paid), 'server-lost' (the provider doesn't have it any more). Null: not by a final save.",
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
    stop_id: {
      type: "uuid",
      desc: "Names that stop. The same instance can have several, one after a cancelled one: the owner agrees to lose changes for only one of them.",
    },
    stop_requested_at: {
      type: "timestamp",
      desc: "When the final save for stop_instance was first attempted; its time budget counts from here.",
    },
    stop_attempt_at: {
      type: "timestamp",
      desc: "When the final save was last attempted. Null: not yet, not since nobody pays, or not since the owner had it saved meanwhile: the next try is due.",
    },
    stop_attempts: {
      type: "integer",
      desc: "How often it was attempted for stop_instance. Unlike `attempts`, the saves that are made while a stop waits don't reset it.",
    },
    stop_paid_until: {
      type: "timestamp",
      desc: "Until when somebody pays for stop_instance, as it was known at the last look. Null: without an end, or not known. If the next look comes later, its unpaid time began here.",
    },
    discard_agreed_at: {
      type: "timestamp",
      desc: "When the owner agreed that stop_instance is stopped although its final save failed. Void once the stop is cancelled.",
    },
    discard_agreed_by: { type: "uuid", desc: "The account that agreed." },
    discard_shown_save_at: {
      type: "timestamp",
      desc: "The time of the last good save that the owner was shown when agreeing; null: that there is none.",
    },
    owner_told: {
      type: "map",
      pg_type: "JSONB",
      desc: "What its owner was told last, for each kind of notice, and the admins (kind:admins): {kind: {episode, at}} (cloud-home/notices.ts).",
    },
    lost_changes: {
      type: "array",
      pg_type: "JSONB",
      desc: "Stops without a final save that the owner didn't agree to and hasn't been told yet: [{instance, because, tried, last_good_save_at, at, admins_told}]. Written with released_because, and unlike that kept when the VM starts again.",
    },
    unpaid_day: {
      type: "string",
      pg_type: "VARCHAR(10)",
      desc: "The UTC day (YYYY-MM-DD) that unpaid_ms and unpaid_usd count for. Time that goes on over midnight counts for the day it began.",
    },
    unpaid_ms: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "How long the VM's servers ran on that day for a final save while nobody paid for them (limit: cloud-home/policy.ts).",
    },
    unpaid_usd: {
      type: "number",
      pg_type: "DOUBLE PRECISION",
      desc: "The price of that time in USD.",
    },
    unpaid_usd_per_hour: {
      type: "number",
      pg_type: "DOUBLE PRECISION",
      desc: "What unpaid_instance costs, as it was counted last (0: not known). Its time is counted up to its end with this.",
    },
    unpaid_instance: {
      type: "string",
      desc: "The VM instance whose unpaid time was counted last.",
    },
    unpaid_counted_at: {
      type: "timestamp",
      desc: "Its time is counted up to here, and goes on being counted. Null: somebody pays.",
    },
    unpaid_try_day: {
      type: "string",
      pg_type: "VARCHAR(10)",
      desc: "The unpaid_day on which a try got more time than was left of the limit. There is one such try a day.",
    },
    last_restore_at: { type: "timestamp" },
    push_started_at: {
      type: "timestamp",
      desc: "When a push last started, written before it runs and never cleared. From the first one on, the volume may have been saved: a server no longer starts from an empty folder because R2 has no HEAD.",
    },
    init_attempt: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "How many times creating the repository was permitted: the number of the latest permit. Only that one's init can be recorded.",
    },
    head_paused_until: {
      type: "timestamp",
      desc: "The hub doesn't open the volume before this to read its HEAD, because the last read used up its time. Null after one that worked.",
    },
    head_pauses: {
      type: "integer",
      desc: "How many reads of HEAD in a row used up their time: each makes the next pause longer.",
    },
    push_attempt: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "How many pushes were started, set together with push_started_at: the number of the latest. Only that one can be confirmed as a save.",
    },
    push_instance: {
      type: "string",
      desc: "The VM instance on which the push push_attempt was started.",
    },
    push_confirmed_attempt: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The push_attempt that was last confirmed as a save: each is recorded once, however often it is confirmed.",
    },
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
    restore_started_instance: {
      type: "string",
      desc: "The server that began to start from a save, or with an empty folder, before anything was put on its disk. It may only ever start from that one: another save would be mixed with its files.",
    },
    restore_started_snapshot: {
      type: "string",
      desc: "The save that restore_started_instance starts from. Null: an empty folder.",
    },
    restore_number: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The number of the last try to restore, or to find out how one ended. A server does nothing for a lower one than it has seen.",
    },
    restore_grant: {
      type: "map",
      pg_type: "JSONB",
      desc: "A server was permitted to put the restored folder in the place of /home/user, and it isn't known yet whether it did: {instance, snapshot, number, stop_generation, at}. Until that is known, the server isn't deleted and nothing else is restored.",
    },
    no_answer: {
      type: "map",
      pg_type: "JSONB",
      desc: "A start or a stop waits for this server, which gives no usable answer: {instance, since}. It goes on counting through other starts and stops, until the server has answered, or its files were saved. After an admin's 'keep' it counts from that. After a limit the server is held (server_hold).",
    },
    not_exchanged: {
      type: "map",
      pg_type: "JSONB",
      desc: "How often a start's last step on this server ended without the restored folder in the place of /home/user, as the server itself said: {instance, since, times}. After a limit the start fails.",
    },
    server_hold: {
      type: "map",
      pg_type: "JSONB",
      desc: "A server whose records don't agree with this row, so its files may be the only copy: {instance, since, why, keep?}. It isn't deleted before an admin has looked (keep: they said that its /home/user is right) or its owner deletes the VM.",
    },
    disk_room_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The room for /home on the disk of restore_started_instance before anything was restored. Null: not known.",
    },
    home_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "What the files in the save of head_generation need on a disk, measured on the server right after its push (a file with several hard links counts once, a sparse one without its holes): a new server's disk must have room for it. Null: not known, for example because the hub learned of that save only at a restore.",
    },
    save_failing_since: {
      type: "timestamp",
      desc: "When the first of the failed saves since the last good one failed. Null: the last one worked.",
    },
    save_waits_for: {
      type: "string",
      pg_type: "VARCHAR(16)",
      desc: "Who must act before a failed save is tried again: owner (tried again when the owner asks, and once an hour), operator (not at all). Null: it is tried again by itself.",
    },
    save_requested_at: {
      type: "timestamp",
      desc: "When the owner asked for a save that wasn't tried since. The next push clears it when it starts, or a save that fails before that, unless it was asked for after that one began.",
    },
    save_waits_until: {
      type: "timestamp",
      desc: "Saves on a timer aren't tried before this: the drive has reached what may be added to it on one day (added_day_bytes). Only while saves fail.",
    },
    attempts: {
      type: "integer",
      desc: "Tries in a row that led to nothing on attempts_instance: saves that failed or couldn't be confirmed, or reads of HEAD at its start.",
    },
    attempts_instance: { type: "string", desc: "See attempts." },
    emptied_at: {
      type: "timestamp",
      desc: "When a push saved an empty folder over the last confirmed save (HEAD in R2 then moved to a version without files). Until the next confirmed save, a restore doesn't accept a HEAD newer than head_generation.",
    },
    error: { type: "string", desc: "Last error, for the owner and ops." },
    stored_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "The size of all its objects in R2 when the storage meter last measured it (cloud-home/storage-meter.ts). Null: never. A measurement that failed doesn't change it.",
    },
    stored_bytes_at: {
      type: "timestamp",
      desc: "When stored_bytes was measured.",
    },
    measure_next_at: {
      type: "timestamp",
      desc: "When the storage meter may measure it next; an hour after the last try, if that failed. Null: at once. While it is measured, its exact value is the claim of the worker that does it.",
    },
    measure_error: {
      type: "string",
      desc: "Why the last measurement failed (sanitized). Null after a good one.",
    },
    charge_from: {
      type: "timestamp",
      desc: "The storage isn't billed for any time before this; null: at all. Set once, by its first measurement (cloud-home/storage-meter.ts).",
    },
    charged_through: {
      type: "timestamp",
      desc: "Up to when its storage is carried over into purchases: the beginning of the open one, or the end of the last (cloud-home/charge.ts). Null: none was made.",
    },
    added_day: {
      type: "string",
      pg_type: "VARCHAR(10)",
      desc: "The UTC day that added_day_bytes is about (YYYY-MM-DD).",
    },
    added_day_bytes: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Bytes that saves added on added_day.",
    },
    pushed_bytes_since_measured: {
      type: "integer",
      pg_type: "BIGINT",
      desc: "Bytes confirmed saves added since stored_bytes was measured (all of them, if never): with stored_bytes, the hub's size estimate for the storage cap.",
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
    sb_cloud_build: {
      type: "map",
      pg_type: "JSONB",
      desc: "The build of sb-cloud that was installed on a server last: {instance, sha256, cleans_up}. cleans_up: the volume can be cleaned up while that server saves it (cloud-home/build-policy.ts).",
    },
    retention_next_at: {
      type: "timestamp",
      desc: "When the volume may be cleaned up next (cloud-home/retention.ts). While a run has it, when its hub is taken for dead. Null: at once.",
    },
    retention_run_id: {
      type: "uuid",
      desc: "The run that has the volume, or had it when its hub died: only that run can end itself.",
    },
    retention_last_at: {
      type: "timestamp",
      desc: "When the last clean-up worked (with the setting 'look': when what it would remove was found out).",
    },
    retention_error: {
      type: "string",
      desc: "Why the last one failed, or removed nothing (a fixed word, never sb-cloud's text). Null after a good one.",
    },
    retention_removal_began: {
      type: "timestamp",
      desc: "When a clean-up was last allowed to remove something. A save that goes on at that moment can be refused because of it.",
    },
    retention_removal_ended: {
      type: "timestamp",
      desc: "When that removal ended. Null while it goes on, or if its hub died.",
    },
    retention_removal_excused: {
      type: "boolean",
      desc: "A stop's try to save that was refused because of that removal was given back: there is one such try for each removal.",
    },
    retention_blocked: {
      type: "string",
      pg_type: "VARCHAR(32)",
      desc: "history-orphaned: more of the volume's history than usual isn't reached from its newest version. It isn't cleaned up until a person has looked and set this to null.",
    },
    created_at: { type: "timestamp" },
    updated_at: { type: "timestamp" },
  },
});
