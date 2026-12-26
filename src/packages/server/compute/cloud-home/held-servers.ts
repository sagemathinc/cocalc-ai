/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The servers that nobody may touch before a person has looked (restore-grant.ts), for
// the admins: which there are, and what an admin decides about one. They are switched off
// (switchOffHeldServer in worker.ts), so only those cost much where that hasn't worked.
// See "A held server" in docs/managed-vm-cloud-home.md.

import getPool from "@cocalc/database/pool";
import type { HeldComputeServer } from "@cocalc/conat/hub/api/compute";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";
import {
  recordCloudVolumeEvent,
  recordCloudVolumeEventBestEffort,
  type CloudVolumeAuditEvent,
} from "./audit";
import { giveUpHeldServer } from "./final-save";
import { isSeenHold, keepHeldServer, type SeenHold } from "./restore-grant";
import { HELD_SERVER_MESSAGE } from "./run";
import {
  getVmCloudVolume,
  parseCloudHomeInstance,
  type ServerHold,
} from "./volumes";

const DECIDED_MESSAGE =
  "CoCalc's admins have looked at this VM's server. You can start the VM again.";
export const HELD_SERVERS_SUBJECT = "VM servers wait for an admin";
export const UNDECIDED_STOPS_SUBJECT =
  "VM stops wait, as it isn't known how a restore ended";

/** Those of this bay, the longest held first. */
export async function listHeldServers(): Promise<HeldComputeServer[]> {
  const { rows } = await getPool().query<
    { hold: ServerHold; off: boolean; usd_per_hour: string | null } & Pick<
      HeldComputeServer,
      | "vm_id"
      | "vm_name"
      | "volume_id"
      | "owner_account_id"
      | "provider"
      | "region"
      | "volume_state"
    >
  >(
    `SELECT vm.id AS vm_id, vm.name AS vm_name, home.id AS volume_id,
            vm.owner_account_id, vm.provider, vm.region, home.state AS volume_state,
            home.server_hold AS hold,
            COALESCE(vm.metadata #>> '{provider_observation,state}'
              IN ('stopped', 'missing'), FALSE) AS off,
            vm.metadata #>> ARRAY['billing', 'running_rates',
              vm.effective_pricing_model, 'hourly_cost_usd'] AS usd_per_hour
       FROM compute_cloud_volumes AS home
       JOIN compute_vms AS vm ON vm.id=home.vm_id
      WHERE home.owning_bay_id=$1 AND home.server_hold IS NOT NULL
      ORDER BY home.server_hold ->> 'since', vm.id`,
    [getConfiguredBayId()],
  );
  return rows.map(({ hold, usd_per_hour, ...row }) => ({
    ...row,
    instance: hold.instance,
    since: hold.since,
    why: hold.why,
    decided: hold.keep ? "keep" : null,
    usd_per_hour: usd_per_hour === null ? null : Number(usd_per_hour),
  }));
}

const LOOK_AGAIN = 'look at the list again ("cocalc vm held-servers")';
/** (which of them it was is recorded) */
const REFUSED = {
  changed: `it isn't held any more as it was in your list: ${LOOK_AGAIN}`,
  decided: "an admin has already decided that its files are saved",
  deleting: "its /home is being deleted, so it can't be saved any more",
  "other-server": "the VM has another server now",
} as const;

/** (An older command line doesn't name it: nothing is guessed for it.) */
function requireSeen(vm_id: string, { instance, since, decided }: SeenHold) {
  const at = new Date(since);
  if (
    !/^[0-9a-f-]{36}:g\d{1,15}$/.test(instance) ||
    parseCloudHomeInstance(instance).vm_id !== vm_id ||
    isNaN(at.valueOf()) ||
    at.toISOString() !== since ||
    (decided !== null && decided !== "keep")
  ) {
    throw new Error(
      `name the held server as it is in the list (instance, since and decided): ${LOOK_AGAIN}`,
    );
  }
}

/** An admin has looked at the server. `seen` is its hold as it was in the list then. If
 * there is another one now, or somebody has decided since, nothing is done: the admin
 * hasn't seen that.
 * - keep: its /home/user is right. It is marked and saved from now on: when the VM starts
 *   again, or by the stop that waits for it
 * - give-up: nothing on it is needed. It is deleted by the stop that waits for it, and
 *   what it hadn't saved is lost: its owner is told, as for a server that vanished */
export async function decideHeldServer({
  vm_id,
  seen,
  decision,
  account_id,
}: {
  vm_id: string;
  seen: SeenHold;
  decision: "keep" | "give-up";
  account_id: string;
}): Promise<void> {
  requireSeen(vm_id, seen);
  const found = await getVmCloudVolume(vm_id);
  if (!found) throw new Error("this VM has no held server");
  const event = (
    status: CloudVolumeAuditEvent["status"],
    details: CloudVolumeAuditEvent["details"],
  ): CloudVolumeAuditEvent => ({
    volume_id: found.id,
    action: "cloud_home_server_hold_ended",
    status,
    actor_kind: "account",
    actor_account_id: account_id,
    details: { ...seen, decision, ...details },
  });
  const decide = decision === "keep" ? keepHeldServer : giveUpHeldServer;
  const { volume, applied } = await decide(found.id, seen, async (_v, db) => {
    await recordCloudVolumeEvent(
      event("success", { why: found.server_hold?.why }),
      db,
    );
    // (a start that was given up for it has it as its reason, which is shown once it is
    //  stopped)
    await db.query(
      `UPDATE compute_vms
          SET error=NULLIF(error, $2),
              metadata=CASE WHEN metadata #>> '{provision_failures,error}'=$2
                THEN jsonb_set(metadata, '{provision_failures,error}', to_jsonb($3::TEXT))
                ELSE metadata END
        WHERE id=$1`,
      [vm_id, HELD_SERVER_MESSAGE, DECIDED_MESSAGE],
    );
  });
  if (applied) return;
  const already =
    decision === "keep" &&
    !!volume &&
    isSeenHold(volume, { ...seen, decided: "keep" });
  // (what was decided is recorded already)
  if (already) throw new Error(REFUSED.decided);
  const refused =
    !volume || !isSeenHold(volume, seen)
      ? "changed"
      : volume.state === "deleting"
        ? "deleting"
        : "other-server";
  await recordCloudVolumeEventBestEffort(event("failure", { refused }));
  throw new Error(REFUSED[refused]);
}

/** Once a day, as long as there is one, and at once if something changes. (Only what stays
 * the same as long as nobody does anything: see conditionAlert.) */
export async function alertHeldServers(): Promise<number> {
  const held = await listHeldServers();
  if (!held.length) {
    await conditionCleared(HELD_SERVERS_SUBJECT);
    return 0;
  }
  const usd = (value: number | null) =>
    value === null ? "unknown" : `$${value.toFixed(2)}`;
  await conditionAlert({
    subject: HELD_SERVERS_SUBJECT,
    body: [
      `${held.length} server(s) of VMs on ${getConfiguredBayId()} wait until an admin has looked. Nobody can use them until then:`,
      "",
      ...held
        .slice(0, 50)
        .map(
          (s) =>
            `- VM ${s.vm_id} (${s.provider} ${s.region}), since ${s.since}: "${s.why}". ${s.off ? "It is off, so only its disk costs something" : `IT ISN'T OFF YET, and costs ${usd(s.usd_per_hour)} per hour`}${s.decided ? "; to be saved, but that isn't done yet" : ""}`,
        ),
      "",
      `See "A held server" in docs/managed-vm-cloud-home.md. The list: "cocalc vm held-servers".`,
    ].join("\n"),
    reminderMinutes: 24 * 60,
    required: true,
  });
  return held.length;
}

/** The stops and deletes that wait because the hub can't find out whether the VM's server
 * has its /home, or which save that came from: mostly because it can't read the bucket. Only
 * if the restore has been undecided for an hour. (A server that gives no answer is held
 * after a while.) Once a day, like those above. */
export async function alertUndecidedStops(): Promise<number> {
  const { rows } = await getPool().query<{
    vm_id: string;
    provider: string;
    region: string;
    volume_id: string;
    bucket: string;
    since: string;
  }>(
    `SELECT vm.id AS vm_id, vm.provider, vm.region, home.id AS volume_id, home.bucket,
            home.restore_grant ->> 'at' AS since
       FROM compute_cloud_volumes AS home
       JOIN compute_vms AS vm ON vm.id=home.vm_id
      WHERE home.owning_bay_id=$1 AND home.server_hold IS NULL
        AND home.state <> 'deleting' AND vm.deleted_at IS NULL
        AND vm.desired_state IN ('stopped', 'deleted')
        AND (home.restore_grant ->> 'at')::TIMESTAMPTZ < NOW() - interval '1 hour'
      ORDER BY since, vm.id`,
    [getConfiguredBayId()],
  );
  if (!rows.length) {
    await conditionCleared(UNDECIDED_STOPS_SUBJECT);
    return 0;
  }
  await conditionAlert({
    subject: UNDECIDED_STOPS_SUBJECT,
    body: [
      `${rows.length} VM(s) on ${getConfiguredBayId()} are to be stopped or deleted, but CoCalc can't find out whether the server has the restored /home, or which save that came from. Mostly that is because it can't read the bucket. The servers run on, and nothing on them is given up:`,
      "",
      ...rows
        .slice(0, 50)
        .map(
          (s) =>
            `- VM ${s.vm_id} (${s.provider} ${s.region}), volume ${s.volume_id} in the bucket ${s.bucket}, since ${s.since}`,
        ),
      "",
      `See "A stop that hangs" in docs/managed-vm-cloud-home.md.`,
    ].join("\n"),
    reminderMinutes: 24 * 60,
    required: true,
  });
  return rows.length;
}
