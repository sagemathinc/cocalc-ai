/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Tells the owners of VMs, and the admins, what is wrong with a cloud /home, without
// being asked (docs/managed-vm-cloud-home.md: "Notices"). Everything is decided from the
// volume's row, so a hub that was down, or a notice that couldn't be sent, only makes it
// later, unless what is wrong has passed by then. Lost changes don't pass: they are told as
// long as the volume isn't deleted. The compute worker runs it (worker.ts).

import { v5 as uuidv5 } from "uuid";
import getLogger from "@cocalc/backend/logger";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { localAccountRowIfHomedHere } from "@cocalc/server/inter-bay/accounts";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { receiveCloudHomeNotice } from "@cocalc/server/notifications/cloud-home";
import type {
  CloudHomeNotice,
  CloudHomeNoticeKind,
} from "@cocalc/util/cloud-home-notices";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import {
  cloudHomeSaveHealth,
  extraTryUsed,
  type CloudHomeSaveHealth,
} from "./policy";
import {
  listCloudVolumes,
  parseCloudHomeInstance,
  type CloudVolume,
  type LostChanges,
} from "./volumes";

const logger = getLogger("server:compute:cloud-home:notices");

const HOUR = 60 * 60_000;
/** what lasts is told again after this */
export const TELL_AGAIN_MS = 24 * HOUR;
/** saves that fail, work and fail again are told no more often than this */
export const TELL_APART_MS = 4 * HOUR;

interface Due {
  kind: CloudHomeNoticeKind;
  /** the same one is told once, or once a day if it is something that lasts */
  episode: string;
  lasts: boolean;
  /** the admins have to know too (and don't already, from final-save.ts) */
  admins: boolean;
  /** for changes-lost */
  lost?: LostChanges;
}

/** What is wrong now, whether or not the owner knows it. */
export function cloudHomeProblems(
  v: CloudVolume,
  /** the VM's present server; null: it is deleted */
  instance: string | null,
  health: CloudHomeSaveHealth,
  now = Date.now(),
): Due[] {
  const lost = v.lost_changes ?? [];
  const due = lost.map(
    (lost): Due => ({
      kind: "changes-lost",
      episode: lost.instance,
      lasts: false,
      admins: lost.because !== "discarded",
      lost,
    }),
  );
  // (its server is gone, or the next one is only starting)
  if (v.restored_instance === null || v.restored_instance !== instance)
    return due;
  const { waits_for } = health;
  const unpaid = isUnpaid(v);
  if (
    health.stop_fails ||
    // (then there is an hour at most to do something about it)
    (health.stop_id && unpaid && health.failing_since)
  ) {
    due.push({
      kind: "stop-waits",
      episode: `${health.stop_id}:${unpaid ? "unpaid" : "paid"}`,
      lasts: true,
      admins: waits_for === null,
    });
  } else if (health.lasting) {
    const since = health.failing_since ?? health.last_good_save_at;
    due.push({
      kind: "save-fails",
      episode: since?.toISOString() ?? v.restored_instance,
      lasts: true,
      admins: waits_for !== "owner",
    });
  }
  // (while nobody pays it is too late to say so)
  if (!unpaid && extraTryUsed(v, now)) {
    due.push({
      kind: "no-last-save",
      episode: v.unpaid_try_day!,
      lasts: false,
      admins: false,
    });
  }
  if (health.needs_larger_disk) {
    due.push({
      kind: "larger-disk",
      episode: v.restored_instance,
      lasts: false,
      admins: false,
    });
  }
  return due;
}

const isUnpaid = (v: CloudVolume) =>
  !!v.stop_id &&
  v.unpaid_instance === v.stop_instance &&
  v.unpaid_counted_at !== null;

/** What was told is noted for the owner and for the admins by itself: one of them may be
 * told while the other can't be. (Of lost changes on each loss: there can be several.) */
const toldAs = (due: Due, to: "owner" | "admins") =>
  to === "owner" ? due.kind : `${due.kind}:admins`;

function toldAlready(
  v: CloudVolume,
  due: Due,
  to: "owner" | "admins",
  now: number,
): boolean {
  // (one that the owner was told of isn't in the list any more)
  if (due.lost) return to === "admins" && !!due.lost.admins_told;
  const told = v.owner_told?.[toldAs(due, to)];
  if (!told) return false;
  const ago = now - Date.parse(told.at);
  if (told.episode === due.episode) return !due.lasts || ago < TELL_AGAIN_MS;
  return due.kind === "save-fails" && ago < TELL_APART_MS;
}

async function noteTold(
  v: CloudVolume,
  due: Due,
  to: "owner" | "admins",
  now: number,
) {
  if (due.lost) {
    // (one statement each: another stop can add a loss at any time)
    await getPool().query(
      to === "owner"
        ? `UPDATE compute_cloud_volumes
              SET lost_changes = (SELECT jsonb_agg(lost)
                                    FROM jsonb_array_elements(lost_changes) lost
                                   WHERE lost->>'instance' <> $2)
            WHERE id=$1`
        : `UPDATE compute_cloud_volumes
              SET lost_changes = (SELECT jsonb_agg(
                                    CASE WHEN lost->>'instance' = $2
                                         THEN lost || '{"admins_told": true}'
                                         ELSE lost END)
                                    FROM jsonb_array_elements(lost_changes) lost)
            WHERE id=$1`,
      [v.id, due.lost.instance],
    );
    return;
  }
  const told = { episode: due.episode, at: new Date(now).toISOString() };
  await getPool().query(
    `UPDATE compute_cloud_volumes
        SET owner_told = COALESCE(owner_told, '{}') || $2::jsonb
      WHERE id=$1`,
    [v.id, JSON.stringify({ [toldAs(due, to)]: told })],
  );
}

let cursor: string | null = null;

/** One pass over the next `limit` volumes of this bay. The compute worker calls it every
 * minute: while one goes on, another call only waits for it. */
export const tellCloudHomeOwners = reuseInFlight(
  async ({ limit = 200 }: { limit?: number } = {}): Promise<void> => {
    const found = await listCloudVolumes({ after: cursor, limit });
    cursor = found.length < limit ? null : found[found.length - 1].volume.id;
    /** bays that didn't answer (DIRECTORY: whoever knows the home bays): not each of their
     * owners is worth another wait */
    const silent = new Set<string>();
    for (const { volume, vm, instance } of found) {
      const now = Date.now();
      const health = cloudHomeSaveHealth(volume, now);
      for (const due of cloudHomeProblems(volume, instance, health, now)) {
        try {
          if (due.admins && !toldAlready(volume, due, "admins", now)) {
            alertAdmins(volume, due);
            await noteTold(volume, due, "admins", now);
          }
          if (toldAlready(volume, due, "owner", now)) continue;
          if (await sendToOwner(notice(volume, vm, due, health), silent))
            await noteTold(volume, due, "owner", now);
        } catch (err) {
          logger.warn("cloud /home: a notice couldn't be sent; tried again", {
            volume_id: volume.id,
            kind: due.kind,
            err: `${err}`,
          });
        }
      }
    }
  },
  { createKey: () => "" },
);

function notice(
  v: CloudVolume,
  vm: { id: string; name: string } | null,
  { kind, episode, lasts, lost }: Due,
  health: CloudHomeSaveHealth,
): CloudHomeNotice {
  // The same until it is recorded as told: sent twice, it is stored once.
  const repeat = lasts ? (v.owner_told?.[kind]?.at ?? "") : "";
  // (the volume can belong to another VM since, or to none)
  const vm_id = lost ? parseCloudHomeInstance(lost.instance).vm_id : v.vm_id!;
  return {
    id: uuidv5(`cloud-home:${v.id}:${kind}:${episode}:${repeat}`, uuidv5.URL),
    account_id: v.owner_account_id,
    vm_id,
    vm_name: vm?.id === vm_id ? vm.name.slice(0, 200) : "",
    kind,
    last_good_save_at: lost
      ? lost.last_good_save_at
      : (health.last_good_save_at?.toISOString() ?? null),
    why: health.why?.slice(0, 500) ?? null,
    waits_for: health.waits_for,
    unpaid: isUnpaid(v),
    lost: lost
      ? {
          at: lost.at,
          unpaid: lost.because === "no-credit",
          tried: lost.tried,
          ...(lost.because === "server-lost" ? { gone: true } : {}),
        }
      : null,
    sizes: health.needs_larger_disk,
  };
}

/** The bay wasn't reached, or didn't answer in time. Unlike an answer that is an error,
 * that will be the same for its other owners. */
const isSilent = (err: unknown) =>
  [408, 499, 503, "CONNECTION_LOST"].includes(
    (err as { code?: number | string } | null)?.code ?? "",
  );

const DIRECTORY = "";

/** Undefined if that can't be found out in this pass. */
async function homeBayOf(
  account_id: string,
  silent: Set<string>,
): Promise<string | undefined> {
  if (silent.has(DIRECTORY)) {
    // (this bay knows its own accounts by itself)
    return (await localAccountRowIfHomedHere(account_id))
      ? getConfiguredBayId()
      : undefined;
  }
  try {
    return (await resolveAccountHomeBay({ account_id })).home_bay_id;
  } catch (err) {
    if (isSilent(err)) silent.add(DIRECTORY);
    throw err;
  }
}

/** To the owner's home bay, where a notice with the same id is stored once. False if that
 * bay, or the directory, is in `silent`: then it is for a later pass. */
async function sendToOwner(
  notice: CloudHomeNotice,
  silent: Set<string>,
): Promise<boolean> {
  const home_bay_id = await homeBayOf(notice.account_id, silent);
  if (home_bay_id === getConfiguredBayId()) {
    await receiveCloudHomeNotice(notice);
    return true;
  }
  if (!home_bay_id || silent.has(home_bay_id)) return false;
  try {
    await createInterBayAccountLocalClient({
      client: getInterBayFabricClient(),
      dest_bay: home_bay_id,
      timeout: 5000,
    }).computeFundingReceiveCloudHomeNotice(notice);
    return true;
  } catch (err) {
    if (isSilent(err)) silent.add(home_bay_id);
    throw err;
  }
}

const FOR_ADMINS: { [kind in CloudHomeNoticeKind]?: string } = {
  "save-fails": "Its saves fail, or none is made, and that doesn't pass.",
  "stop-waits":
    "It is to be stopped, but its final save fails, so it runs on and costs.",
  "changes-lost":
    "It was stopped because nobody paid, and without a final save (it failed, or the time for it was used up that day): changes since the last good save are lost.",
};

const SERVER_LOST =
  "Its provider doesn't have its server any more, and CoCalc didn't delete it: changes since the last good save are lost.";

function alertAdmins(v: CloudVolume, { kind, lost }: Due) {
  const what = lost?.because === "server-lost" ? SERVER_LOST : FOR_ADMINS[kind];
  const vm_id = lost ? parseCloudHomeInstance(lost.instance).vm_id : v.vm_id;
  void adminAlert({
    // (an alert with the same subject is dropped for a day, and each loss is another one)
    subject: `Cloud /home of a VM, ${kind}: volume ${v.id}${lost ? `, server ${lost.instance}` : ""}`,
    body: `The VM ${vm_id}: ${what} The reason is in \`error\` of its row in compute_cloud_volumes. See docs/managed-vm-cloud-home.md.`,
    dedupMinutes: TELL_AGAIN_MS / 60_000,
    dedupBySubject: true,
  });
}
