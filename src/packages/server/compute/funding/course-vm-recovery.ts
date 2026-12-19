/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Recovering a course VM whose deletion deadline passed (stop first, never
// delete first: CoCalc stopped it and kept it). Its deadline can be moved,
// on the VM's owning bay only (a call on another bay is refused like an
// unknown VM; cross-bay routing is a follow-up), by the course's payer (the instructor named in the
// VM's funding binding, never a value the caller sends) or by an admin
// (support), never by the student who owns it nor by an agent: extending it
// spends the course's money. The new deadline is bounded by the course
// funding as it is now (its pool and the student's grant), and only a
// stopped VM with a deadline is changed (a restart then reserves funding
// within it, with its usual admission). Each change is an
// audit event naming the actor; a replay of the same request changes
// nothing again.

import getPool from "@cocalc/database/pool";
import { randomUUID } from "node:crypto";
import isAdmin from "@cocalc/server/accounts/is-admin";
import { payerFundingIsLocal } from "./vm-funding";
import { VM_FUNDING_MARGIN_MS, VM_FUNDING_RUN_MS } from "./vm-reservations";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { isReservedSystemKey } from "@cocalc/server/compute/system-keys";
import type { ComputeVmRow } from "@cocalc/server/compute/types";

export const RECOVER_COURSE_VM_DEADLINE_ACTION = "recover_course_deadline";

/** The one refusal for a VM that isn't on this bay, doesn't exist, isn't a
 * course VM or that the caller may not recover: it reveals neither that the
 * VM exists, nor whose it is, nor where. */
export const COURSE_VM_RECOVERY_REFUSAL =
  "VM not found here. If you pay for this course VM, contact support.";

function refuse(message: string, code: number): never {
  throw Object.assign(new Error(message), { code });
}

export async function recoverCourseVmDeadline(opts: {
  /** the caller, from the authenticated session (never a client value) */
  account_id: string;
  /** set when the caller is an agent: always refused */
  agent?: boolean;
  vm_id: string;
  /** the new deadline; omitted or null: the end of the course funding (pool and grant) */
  until?: Date | null;
  idempotency_key: string;
}): Promise<ComputeVmRow> {
  // (refused before anything is read or changed)
  if (opts.agent) {
    refuse("an agent cannot change a course VM's deletion deadline", 403);
  }
  const key = `${opts.idempotency_key ?? ""}`.trim();
  if (!key || key.length > 200 || isReservedSystemKey(key)) {
    refuse("invalid idempotency_key", 400);
  }
  // (before the transaction: these may ask other bays) the caller's admin
  // status, and whether the course funding of the VM's payer (read without
  // a lock here, checked again under it) is held by this bay's database
  const admin = await isAdmin(opts.account_id);
  const { rows: peek } = await getPool().query(
    `SELECT metadata#>>'{billing,course_funding,binding,payer_account_id}' AS payer
       FROM compute_vms WHERE id=$1 AND owning_bay_id=$2`,
    [opts.vm_id, getConfiguredBayId()],
  );
  const peekPayer: string | undefined = peek[0]?.payer ?? undefined;
  // only for the payer or an admin (anyone else gets the common refusal,
  // whatever this lookup would say); a failed lookup is "unavailable", never
  // an error that would reveal the VM
  let funding: "local" | "remote" | "unavailable" = "unavailable";
  if (peekPayer && (opts.account_id === peekPayer || admin)) {
    try {
      funding = (await payerFundingIsLocal(peekPayer)) ? "local" : "remote";
    } catch {
      funding = "unavailable";
    }
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<ComputeVmRow>(
      "SELECT * FROM compute_vms WHERE id=$1 AND owning_bay_id=$2 FOR UPDATE",
      [opts.vm_id, getConfiguredBayId()],
    );
    const vm = rows[0];
    if (!vm || vm.deleted_at || vm.desired_state === "deleted") {
      refuse(COURSE_VM_RECOVERY_REFUSAL, 404);
    }
    const binding = vm.metadata?.billing?.course_funding?.binding;
    const payer = binding?.payer_account_id;
    // a current COURSE binding (personal funding uses the same slot), and
    // only its payer or an admin; anyone else learns nothing more
    if (
      !binding ||
      binding.source?.kind !== "course" ||
      !payer ||
      binding.source?.payer_account_id !== payer ||
      (opts.account_id !== payer && !admin)
    ) {
      refuse(COURSE_VM_RECOVERY_REFUSAL, 404);
    }
    const replay = await client.query(
      `SELECT 1 FROM compute_resource_events
        WHERE resource_kind='vm' AND resource_id=$1 AND action=$2
          AND idempotency_key=$3 LIMIT 1`,
      [vm.id, RECOVER_COURSE_VM_DEADLINE_ACTION, key],
    );
    if (replay.rows.length) {
      await client.query("COMMIT");
      return vm;
    }
    // (only after authorization) the course funding must be held here: the
    // pool and grant are read from this bay's database, which is only
    // authoritative when it holds them
    if (payer !== peekPayer || funding === "unavailable") {
      refuse(
        "this course's funding can't be checked right now; try again later",
        503,
      );
    }
    if (funding === "remote") {
      refuse(
        "this course's funding is managed on another server of this site, so its VM can't be recovered here yet; contact support",
        409,
      );
    }
    if (vm.state !== "stopped" || vm.desired_state !== "stopped") {
      refuse("stop the VM first: only a stopped VM's deadline is changed", 409);
    }
    // a VM without a deadline has nothing to extend (setting one would
    // shorten it)
    if (!vm.expires_at) {
      refuse("this VM has no deletion deadline to extend", 409);
    }
    // bounded by the course funding as it is NOW (the pool and the
    // student's grant, both live), not by the old run's stop_at: a restart
    // then reserves funding within it, with its usual admission and limits
    const { rows: pools } = await client.query(
      `SELECT state, starts_at, ends_at FROM compute_funding_pools
        WHERE id=$1 AND payer_account_id=$2`,
      [binding.source.pool_id, payer],
    );
    const { rows: grants } = await client.query(
      `SELECT state, starts_at, ends_at, beneficiary_account_id
         FROM compute_funding_grants WHERE id=$1 AND pool_id=$2`,
      [binding.source.grant_id, binding.source.pool_id],
    );
    const now = Date.now();
    const live = (source: any) =>
      !!source &&
      ["active", "scheduled"].includes(source.state) &&
      new Date(source.starts_at).valueOf() <= now &&
      new Date(source.ends_at).valueOf() > now;
    if (
      !live(pools[0]) ||
      !live(grants[0]) ||
      grants[0].beneficiary_account_id !== vm.owner_account_id
    ) {
      refuse(
        "the course funding for this VM has ended; renew it before extending the deadline",
        409,
      );
    }
    const fundingEnd = new Date(
      Math.min(
        new Date(pools[0].ends_at).valueOf(),
        new Date(grants[0].ends_at).valueOf(),
      ),
    );
    const until =
      opts.until == null
        ? fundingEnd
        : new Date(
            Math.min(new Date(opts.until).valueOf(), fundingEnd.valueOf()),
          );
    // long enough to restart (the minimum a restart reserves); say why
    // when the course funding's end is what limits it
    const minimum = VM_FUNDING_RUN_MS + VM_FUNDING_MARGIN_MS;
    if (until.valueOf() - Date.now() < minimum) {
      refuse(
        until.valueOf() === fundingEnd.valueOf()
          ? `the course funding ends at ${fundingEnd.toISOString()}, too soon to restart the VM (a restart needs at least ${minimum / 60_000} minutes); extend the course funding first`
          : `the new deadline must be at least ${minimum / 60_000} minutes from now, so the VM can restart`,
        400,
      );
    }
    // recovery only extends: never below the deadline already set
    if (vm.expires_at && until.valueOf() <= new Date(vm.expires_at).valueOf()) {
      refuse(
        "the new deadline must be later than the current one (recovery only extends it)",
        400,
      );
    }
    // the deadline, the "lease expired" error and why CoCalc ended the VM,
    // in one statement
    const { rows: updated } = await client.query<ComputeVmRow>(
      `UPDATE compute_vms
          SET expires_at=$2,
              error=CASE WHEN error='lease expired' THEN NULL ELSE error END,
              metadata=COALESCE(metadata,'{}'::jsonb) - 'system_end',
              updated_at=NOW()
        WHERE id=$1 RETURNING *`,
      [vm.id, until],
    );
    await client.query(
      `INSERT INTO compute_resource_events (id, resource_kind, resource_id,
         owner_account_id, project_id, actor_account_id, actor_kind, action,
         idempotency_key, old_state, new_state, status, details, created_at)
       VALUES ($1,'vm',$2,$3,$4,$5,$6,$7,$8,$9,$9,'completed',$10,NOW())`,
      [
        randomUUID(),
        vm.id,
        vm.owner_account_id,
        vm.project_id ?? null,
        opts.account_id,
        opts.account_id === payer ? "course-payer" : "admin",
        RECOVER_COURSE_VM_DEADLINE_ACTION,
        key,
        vm.state,
        {
          old_expires_at: vm.expires_at,
          expires_at: until.toISOString(),
          course_funding_end: fundingEnd.toISOString(),
        },
      ],
    );
    await client.query("COMMIT");
    return updated[0];
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
