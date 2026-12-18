/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The owner-visible summary of a cloud /home VM's home volume
// (ComputeVm.cloud_home_status): when /home was last saved and restored, how
// long the save took, whether a save is queued or running, and a short
// sanitized error. Only these columns are read: never the password,
// bucket, snapshot or credentials.

import getPool from "@cocalc/database/pool";
import type { ComputeVmCloudHomeStatus } from "@cocalc/conat/hub/api/compute";
import { MAX_PUSH_SKIP_MS, SAVE_OVERDUE_MS, saveOverdueSql } from "./policy";
import { sanitizeSbCloudText } from "./sb-cloud";

const ERROR_MAX_CHARS = 300;

export interface CloudHomeStatusRow {
  last_push_at: Date | string | null;
  last_push_ms: number | string | null;
  last_push_bytes: number | string | null;
  last_restore_at: Date | string | null;
  error: string | null;
  /** stop_blocked, only for the VM's current instance */
  stop_blocked?: string | null;
  /** restore_failed_instance is the VM's current instance */
  restore_failed?: boolean | null;
  restore_failures?: number | string | null;
  save_request_seq?: number | string | null;
  save_done_seq?: number | string | null;
  save_done_ok?: boolean | null;
  /** see saveOverdueSql */
  save_overdue?: boolean | null;
  stored_bytes?: number | string | null;
  pushed_bytes_since_measured?: number | string | null;
}

const STOP_BLOCKS = ["stale", "repair", "unsaved", "budget"] as const;

function count(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The stored error, sanitized again and cut to one short paragraph. */
export function publicCloudHomeError(error?: string | null): string | null {
  const text = sanitizeSbCloudText(`${error ?? ""}`)
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > ERROR_MAX_CHARS
    ? `${text.slice(0, ERROR_MAX_CHARS - 1)}…`
    : text;
}

export function publicCloudHomeStatus(
  home: CloudHomeStatusRow | undefined,
  saving: boolean,
): ComputeVmCloudHomeStatus {
  return {
    last_save_at: home?.last_push_at ?? null,
    last_save_ms: count(home?.last_push_ms),
    last_save_bytes: count(home?.last_push_bytes),
    last_restore_at: home?.last_restore_at ?? null,
    saving,
    error: publicCloudHomeError(home?.error),
    stop_waiting_for_owner:
      STOP_BLOCKS.find((b) => b === home?.stop_blocked) ?? null,
    restore_failed: !!home?.restore_failed,
    restore_failures: count(home?.restore_failures) ?? 0,
    save_request_seq: count(home?.save_request_seq) ?? 0,
    save_done_seq: count(home?.save_done_seq) ?? 0,
    save_done_ok: home?.save_done_ok ?? null,
    save_overdue: !!home?.save_overdue,
    // the estimate (the last measurement plus what saves added since)
    stored_bytes:
      home?.stored_bytes == null && home?.pushed_bytes_since_measured == null
        ? null
        : (count(home?.stored_bytes) ?? 0) +
          (count(home?.pushed_bytes_since_measured) ?? 0),
  };
}

/** The VMs with a cloud /home save queued or running. */
async function cloudHomeSavesActive(vm_ids: string[]): Promise<Set<string>> {
  const { rows } = await getPool().query(
    `SELECT DISTINCT resource_id FROM compute_resource_work
      WHERE resource_id = ANY($1::uuid[]) AND action = 'cloud_home_save'
        AND state IN ('queued', 'in_progress')`,
    [vm_ids],
  );
  return new Set(rows.map((row) => `${row.resource_id}`));
}

/** The status of each given (cloud /home) VM, by VM id. */
export async function cloudHomeStatuses(
  vm_ids: string[],
): Promise<Map<string, ComputeVmCloudHomeStatus>> {
  const result = new Map<string, ComputeVmCloudHomeStatus>();
  if (!vm_ids.length) return result;
  const [{ rows }, saving] = await Promise.all([
    getPool().query(
      `SELECT v.vm_id, v.last_push_at, v.last_push_ms, v.last_push_bytes,
              v.last_restore_at, v.error, v.restore_failures,
              v.save_request_seq, v.save_done_seq, v.save_done_ok,
              v.stored_bytes, v.pushed_bytes_since_measured,
              CASE WHEN v.stop_instance = vm.id || ':g' || vm.instance_generation
                   THEN v.stop_blocked END AS stop_blocked,
              v.restore_failed_instance = vm.id || ':g' || vm.instance_generation
                AS restore_failed,
              ${saveOverdueSql("$2", "$3")} AS save_overdue
         FROM compute_cloud_volumes v
         JOIN compute_vms vm ON vm.id = v.vm_id
        WHERE v.vm_id = ANY($1::uuid[]) AND v.role = 'home'`,
      [vm_ids, SAVE_OVERDUE_MS, MAX_PUSH_SKIP_MS],
    ),
    cloudHomeSavesActive(vm_ids),
  ]);
  const homes = new Map<string, CloudHomeStatusRow>(
    rows.map((row) => [`${row.vm_id}`, row]),
  );
  for (const id of vm_ids) {
    result.set(id, publicCloudHomeStatus(homes.get(id), saving.has(id)));
  }
  return result;
}
