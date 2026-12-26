/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool from "@cocalc/database/pool";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function earlier(value: any, ms: number): any {
  if (typeof value === "string" && ISO.test(value))
    return new Date(Date.parse(value) - ms).toISOString();
  if (value instanceof Date) return new Date(value.valueOf() - ms);
  if (Array.isArray(value)) return value.map((x) => earlier(x, ms));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, earlier(v, ms)]),
    );
  return value;
}

/** Time passes for these accounts' funded resources: every time stored on
 * their reservations (as payer) and their VMs, volumes and retentions (as
 * owner) moves
 * `minutes` into the past, so the real clock is that much later for them.
 * Pools, grants, consents and usage windows don't move. */
export async function elapse(accounts: string[], minutes: number) {
  const ms = Math.round(minutes * 60_000);
  for (const [table, owner, columns] of [
    [
      "compute_funding_reservations",
      "payer_account_id=ANY($1::uuid[])",
      ["created_at", "dispatched_at", "authorized_until", "pricing_snapshot"],
    ],
    [
      "compute_volumes",
      "owner_account_id=ANY($1::uuid[])",
      [
        "created_at",
        "ready_at",
        "deleted_at",
        "billing_updated_at",
        "metadata",
      ],
    ],
    [
      "compute_course_retentions",
      "owner_account_id=ANY($1::uuid[])",
      ["started_at", "delete_at", "ended_at", "notices"],
    ],
    [
      "compute_vms",
      "owner_account_id=ANY($1::uuid[])",
      [
        "created_at",
        "ready_at",
        "stopped_at",
        "deleted_at",
        "billing_updated_at",
        "metadata",
      ],
    ],
    [
      "compute_vm_instances",
      "vm_id IN (SELECT id FROM compute_vms WHERE owner_account_id=ANY($1::uuid[]))",
      ["running_at", "ready_at", "stopped_at", "deleted_at"],
    ],
  ] as const) {
    const { rows } = await getPool().query(
      `SELECT id,${columns.join(",")} FROM ${table} WHERE ${owner}`,
      [accounts],
    );
    for (const row of rows)
      await getPool().query(
        `UPDATE ${table} SET ${columns.map((c, i) => `${c}=$${i + 2}`).join(",")} WHERE id=$1`,
        [row.id, ...columns.map((c) => earlier(row[c], ms))],
      );
  }
}

/** The provider reports the VM running now. */
export async function observeRunning(vm_id: string) {
  await getPool().query(
    `UPDATE compute_vms SET metadata=jsonb_set(metadata,'{provider_observation}',
      jsonb_build_object('state','running','observed_at',$2::text)) WHERE id=$1`,
    [vm_id, new Date().toISOString()],
  );
}
