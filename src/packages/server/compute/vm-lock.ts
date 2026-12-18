/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** The advisory lock key of a VM's intent: starts, stops, stopped-VM
 * changes, deletion decisions and a first cloud /home volume take it
 * (pg_advisory_xact_lock(hashtext(key))). No imports: low-level modules
 * use it too. */
export function scheduledStopLockKey(id: string) {
  return `compute-scheduled-stop:${id}`;
}
