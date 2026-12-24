/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Tells the owners of VMs, and the admins, what is wrong with a cloud /home, without
// being asked (docs/managed-vm-cloud-home.md: "Notices"). Everything is decided from the
// volume's row, so a hub that was down, or a notice that couldn't be sent, only makes it
// later. Nothing runs this yet.

import { v5 as uuidv5 } from "uuid";
import getLogger from "@cocalc/backend/logger";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { resolveAccountHomeBay } from "@cocalc/server/bay-directory";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { receiveCloudHomeNotice } from "@cocalc/server/notifications/cloud-home";
import type {
  CloudHomeNotice,
  CloudHomeNoticeKind,
} from "@cocalc/util/cloud-home-notices";
import {
  cloudHomeSaveHealth,
  extraTryUsed,
  type CloudHomeSaveHealth,
} from "./policy";
import { listCloudVolumes, type CloudVolume } from "./volumes";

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
}

/** What is wrong now, whether or not the owner knows it. */
export function cloudHomeProblems(
  v: CloudVolume,
  /** the VM's present server; null: it is deleted */
  instance: string | null,
  health: CloudHomeSaveHealth,
  now = Date.now(),
): Due[] {
  const { waits_for } = health;
  if (v.restored_instance === null) {
    // (the next restore clears both)
    const by_us =
      v.released_because === "no-credit" ||
      (v.released_because === "discarded" &&
        v.discard_agreed_by !== v.owner_account_id);
    return by_us
      ? [
          {
            kind: "changes-lost",
            episode: v.released_instance!,
            lasts: false,
            admins: v.released_because === "no-credit",
          },
        ]
      : [];
  }
  if (v.restored_instance !== instance) return [];
  const due: Due[] = [];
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

function toldAlready(v: CloudVolume, due: Due, now: number): boolean {
  const told = v.owner_told?.[due.kind];
  if (!told) return false;
  const ago = now - Date.parse(told.at);
  if (told.episode === due.episode) return !due.lasts || ago < TELL_AGAIN_MS;
  return due.kind === "save-fails" && ago < TELL_APART_MS;
}

let cursor: string | null = null;

/** One pass over the next `limit` volumes of this bay. A maintenance task for every
 * minute or so. */
export async function tellCloudHomeOwners({
  limit = 200,
}: { limit?: number } = {}): Promise<void> {
  const found = await listCloudVolumes({ after: cursor, limit });
  cursor = found.length < limit ? null : found[found.length - 1].volume.id;
  for (const { volume, vm } of found) {
    const now = Date.now();
    const health = cloudHomeSaveHealth(volume, now);
    const instance = vm?.instance ?? null;
    for (const due of cloudHomeProblems(volume, instance, health, now)) {
      if (toldAlready(volume, due, now)) continue;
      if (due.admins) alertAdmins(volume, due);
      try {
        await sendToOwner(notice(volume, vm?.name ?? "", due, health));
        await getPool().query(
          `UPDATE compute_cloud_volumes
              SET owner_told = COALESCE(owner_told, '{}') || $2::jsonb
            WHERE id=$1`,
          [
            volume.id,
            JSON.stringify({
              [due.kind]: {
                episode: due.episode,
                at: new Date(now).toISOString(),
              },
            }),
          ],
        );
      } catch (err) {
        logger.warn("cloud /home: a notice couldn't be sent; tried again", {
          volume_id: volume.id,
          kind: due.kind,
          err: `${err}`,
        });
      }
    }
  }
}

function notice(
  v: CloudVolume,
  vm_name: string,
  { kind, episode }: Due,
  health: CloudHomeSaveHealth,
): CloudHomeNotice {
  return {
    // The same until it is recorded as told: sent twice, it is stored once.
    id: uuidv5(
      `cloud-home:${v.id}:${kind}:${episode}:${v.owner_told?.[kind]?.at ?? ""}`,
      uuidv5.URL,
    ),
    account_id: v.owner_account_id,
    vm_id: v.vm_id!,
    vm_name: vm_name.slice(0, 200),
    kind,
    last_good_save_at: health.last_good_save_at?.toISOString() ?? null,
    why: health.why?.slice(0, 500) ?? null,
    waits_for: health.waits_for,
    unpaid:
      kind === "changes-lost"
        ? v.released_because === "no-credit"
        : isUnpaid(v),
    // (it stays on the row until the next stop)
    tried:
      v.stop_attempts > 0 &&
      v.stop_instance === (v.restored_instance ?? v.released_instance),
    sizes: health.needs_larger_disk,
  };
}

/** To the owner's home bay, where a notice with the same id is stored once. */
async function sendToOwner(notice: CloudHomeNotice): Promise<void> {
  const { home_bay_id } = await resolveAccountHomeBay({
    account_id: notice.account_id,
  });
  if (home_bay_id === getConfiguredBayId()) {
    await receiveCloudHomeNotice(notice);
    return;
  }
  await createInterBayAccountLocalClient({
    client: getInterBayFabricClient(),
    dest_bay: home_bay_id,
    timeout: 5000,
  }).computeFundingReceiveCloudHomeNotice(notice);
}

const FOR_ADMINS: { [kind in CloudHomeNoticeKind]?: string } = {
  "save-fails": "Its saves fail, or none is made, and that doesn't pass.",
  "stop-waits":
    "It is to be stopped, but its final save fails, so it runs on and costs.",
  "changes-lost":
    "It was stopped because nobody paid, and without a final save (it failed, or the time for it was used up that day): changes since the last good save are lost.",
};

function alertAdmins(v: CloudVolume, { kind }: Due) {
  void adminAlert({
    subject: `Cloud /home of a VM, ${kind}: volume ${v.id}`,
    body: `The VM ${v.vm_id}: ${FOR_ADMINS[kind]} The reason is in \`error\` of its row in compute_cloud_volumes. See docs/managed-vm-cloud-home.md.`,
    dedupMinutes: TELL_AGAIN_MS / 60_000,
    dedupBySubject: true,
  });
}
