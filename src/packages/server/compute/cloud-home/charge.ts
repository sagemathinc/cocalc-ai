/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Charges the owner of a VM for its cloud /home, like for a persistent disk: one open
// purchase (cost per hour) for each volume, replaced when the size or the price that is
// billed changes, and by month if it is billed monthly. What an hour costs, and which time
// may be charged at all, is decided in storage-billing.ts. This only carries it over into
// purchases.
//
// - The volume's row says up to where that is done (charged_through). It is written after
//   the purchase. A pass that ended in between is simply made again: the purchases of an
//   account don't overlap, whatever is asked for twice.
// - billing_state is "open" from before the first purchase until the last one is
//   closed. The row of a deleted volume isn't removed before that (deletion.ts).
// - Its owner pays, in the lane that the VM has, or the site: then there is no purchase.
//   (A course can't: requireCloudHomeOffer in offer.ts.) When that changed is stored
//   with the VM (payerChanged), so a pass that comes days later still charges each hour
//   to whom it belongs.
// - Whether the owner can pay makes no difference to the charge.
// - One hub at a time makes a pass over the volumes of a bay (maintenance.ts).

import getLogger from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { nextCalendarMonthStartAfter } from "@cocalc/server/purchases/billing-period";
import {
  closeDedicatedHostPurchaseSessionForAccount,
  closeResourcePurchasesOfClosedAccountLocal,
  reconcileDedicatedHostPurchaseSessionForAccount,
} from "@cocalc/server/project-host/spend";
import { CLOUD_HOME_GB } from "@cocalc/util/consts/cloud-home-price";
import {
  getCloudVolumeStorageBilling,
  type StorageSegment,
} from "./storage-billing";

const logger = getLogger("server:compute:cloud-home:charge");

const CHARGE_ALERT_SUBJECT = "Cloud /home storage isn't charged";

/** A VM's metadata.billing.payer_changes: who paid before, in order. */
export interface PayerChange {
  until: string;
  funding_mode: string;
}

/** What is stored with a VM that has a cloud /home, when who pays for it changes. */
export const payerChanged = (
  billing: { payer_changes?: PayerChange[] },
  change: PayerChange,
) => ({ payer_changes: [...(billing.payer_changes ?? []), change] });

interface Charged {
  id: string;
  owner_account_id: string;
  owning_bay_id: string;
  region: string | null;
  billing_state: "open" | "closed" | null;
  charge_from: Date;
  charged_through: Date | null;
  vm_name: string | null;
  funding_mode: string | null;
  payer_changes: PayerChange[] | null;
  now: Date;
  /** the owner's account was closed, which also ended the drive */
  owner_closed: boolean;
  /** its storage isn't charged after this: see getCloudVolumeStorageBilling */
  ended: boolean;
}

/** Those that are charged, or whose last purchase may be open. */
async function volumes(now?: Date): Promise<Charged[]> {
  const { rows } = await getPool().query<Charged>(
    `SELECT v.id, v.owner_account_id, v.owning_bay_id, v.region, v.billing_state,
            v.charge_from, v.charged_through, vm.name AS vm_name, vm.funding_mode,
            vm.metadata#>'{billing,payer_changes}' AS payer_changes, NOW()::timestamp AS now,
            EXISTS (SELECT 1 FROM accounts a
                     WHERE a.account_id=v.owner_account_id AND a.deleted) AS owner_closed,
            (v.state='deleting' OR v.detached_at IS NOT NULL OR vm.id IS NULL
              OR vm.deleted_at IS NOT NULL) AS ended
       FROM compute_cloud_volumes v
       LEFT JOIN compute_vms vm ON vm.id=COALESCE(v.vm_id, v.detached_from_vm_id)
      WHERE v.owning_bay_id=$1 AND v.charge_from IS NOT NULL
        AND (v.billing_state='open'
             OR (v.state <> 'deleting' AND v.detached_at IS NULL
                 AND vm.deleted_at IS NULL AND vm.id IS NOT NULL))
      ORDER BY v.id`,
    [getConfiguredBayId()],
  );
  return now ? rows.map((row) => ({ ...row, now })) : rows;
}

type Payer = "prepaid" | "credit" | "site";

function payer(funding_mode: string | null): Payer {
  switch (funding_mode) {
    case "account-prepaid":
      return "prepaid";
    case "account-postpaid":
      return "credit";
    case "site-funded":
      return "site";
    default:
      throw new Error("nobody is known to pay for the VM");
  }
}

type Piece = StorageSegment & { by: Payer };

/** Each segment, divided where who pays has changed. */
function byPayer(
  segments: StorageSegment[],
  { payer_changes, funding_mode }: Charged,
): Piece[] {
  const pieces: Piece[] = [];
  for (const segment of segments) {
    let { from } = segment;
    for (const change of [
      ...(payer_changes ?? []),
      { until: segment.to, funding_mode },
    ]) {
      const until = new Date(change.until);
      const to = until < segment.to ? until : segment.to;
      if (to <= from) continue;
      pieces.push({ ...segment, from, to, by: payer(change.funding_mode) });
      from = to;
    }
  }
  return pieces;
}

/** Each piece, divided at the start of every month (UTC). A monthly statement has only
 * what is closed: of a drive that stays as it is, the purchase of each month ends with it
 * (in the lane "credit": reconcileDedicatedHostPurchaseSessionForAccount). */
function byMonth(pieces: Piece[]): Piece[] {
  return pieces.flatMap((piece) => {
    const parts: Piece[] = [];
    for (let { from } = piece; from < piece.to; ) {
      const next = nextCalendarMonthStartAfter(from);
      const to = next < piece.to ? next : piece.to;
      parts.push({ ...piece, from, to });
      from = to;
    }
    return parts;
  });
}

/** Returns whether there still is a row. */
const update = async (id: string, set: string, values: unknown[] = []) =>
  !!(
    await getPool().query(
      `UPDATE compute_cloud_volumes SET ${set} WHERE id=$1`,
      [id, ...values],
    )
  ).rowCount;

/** Of all the purchases of a volume: once its last one is closed, no more is opened,
 * also not by a hub that was held up since before that. */
const terms = ({ charge_from }: Charged) => ({ terms_version: charge_from });

async function open(
  volume: Charged,
  { from, billed_bytes, usd_per_hour, by }: Piece,
): Promise<void> {
  const applied = await reconcileDedicatedHostPurchaseSessionForAccount({
    account_id: volume.owner_account_id,
    host_id: volume.id,
    resource_kind: "compute-volume",
    host_name: `VM cloud drive: ${volume.vm_name ?? volume.id}`,
    host_bay_id: volume.owning_bay_id,
    provider: "cloudflare",
    region: volume.region ?? undefined,
    billing_state: "stopped",
    machine_type: null,
    pricing_model: null,
    funding_lane: by as "prepaid" | "credit",
    hourly_cost_usd: usd_per_hour,
    pricing_snapshot: {
      version: 1,
      billing_state: "stopped",
      hourly_cost_usd: usd_per_hour,
      components: [
        {
          key: "disk",
          label: "Cloud drive",
          hourly_cost_usd: usd_per_hour,
          billing_states: ["running", "stopped"],
        },
      ],
      configuration: { disk_gb: billed_bytes / CLOUD_HOME_GB },
    },
    started_at: from,
    ...terms(volume),
  });
  // (its last one is closed, and only the row doesn't say so yet)
  if (!applied && !volume.ended) throw new Error("the purchase was refused");
}

const close = async (volume: Charged, ended_at: Date, last: boolean) => {
  const purchase = {
    account_id: volume.owner_account_id,
    host_id: volume.id,
    ended_at,
  };
  if (!volume.owner_closed) {
    await closeDedicatedHostPurchaseSessionForAccount({
      ...purchase,
      ...(last ? { ...terms(volume), terms_ended: true } : {}),
    });
  } else if (!(await closeResourcePurchasesOfClosedAccountLocal(purchase))) {
    throw new Error("the owner's account isn't closed any more");
  }
};

async function charge(volume: Charged): Promise<void> {
  const { id, now, ended } = volume;
  let through = volume.charged_through ?? volume.charge_from;
  let isOpen = volume.billing_state === "open";
  const closeAt = async (at: Date, last = false) => {
    if (isOpen) await close(volume, at, last);
    isOpen = false;
    through = at;
    // (one whose deletion was requested meanwhile is left to the next pass)
    await update(
      id,
      `charged_through=$2, billing_state=CASE
         WHEN state='deleting' AND NOT $3 THEN 'open' ELSE 'closed' END`,
      [at, last],
    );
  };
  const pieces = byPayer(
    await getCloudVolumeStorageBilling({
      volume_id: id,
      from: through,
      to: now,
    }),
    volume,
  );
  if (volume.owner_closed) {
    // (nothing new is bought for it: only what its open purchase was made for)
    const [piece] = pieces;
    return await closeAt(isOpen && piece ? piece.to : through, true);
  }
  for (const piece of byMonth(pieces)) {
    // (time without a record isn't charged, nor what the site pays)
    if (isOpen && (piece.by === "site" || piece.from > through)) {
      await closeAt(through);
    }
    if (piece.by !== "site") {
      if (!(await update(id, "billing_state='open'"))) return;
      isOpen = true;
      await open(volume, piece);
      // (written after it as well: then it is found and closed, whatever was
      //  stored meanwhile)
      if (
        !(await update(id, "billing_state='open', charged_through=$2", [
          piece.from,
        ]))
      ) {
        await close(volume, piece.from, true);
        throw new Error("the volume was removed while it was charged");
      }
    }
    through = piece.to;
  }
  if (ended) return await closeAt(through, true);
  // (its last piece goes on, unless its day is over and there is no next one)
  if (isOpen && pieces.length && through >= now) return;
  if (isOpen || pieces.length) await closeAt(through);
}

/** For a maintenance task of every bay, several times an hour. Returns the ids of those
 * that couldn't be charged now; the next pass makes up for it. */
export async function chargeCloudHomes({
  now,
}: {
  /** a time that has passed; only in tests */
  now?: Date;
} = {}): Promise<string[]> {
  const failed: string[] = [];
  for (const volume of await volumes(now)) {
    try {
      await charge(volume);
    } catch (err) {
      failed.push(volume.id);
      logger.warn("cloud /home: a volume couldn't be charged", {
        id: volume.id,
        err,
      });
      const since = volume.charged_through ?? volume.charge_from;
      if (Number(volume.now) - Number(since) < 24 * 60 * 60_000) continue;
      void adminAlert({
        subject: CHARGE_ALERT_SUBJECT,
        body: `The storage of cloud /home ${volume.id} couldn't be charged: ${`${err}`.slice(0, 500)}. It is tried again every few minutes, for all the time since ${new Date(since).toISOString()}. The hub's log has more. See docs/managed-vm-cloud-home.md, Storage: size and price.`,
        dedupMinutes: 24 * 60,
        dedupBySubject: true,
      });
    }
  }
  return failed;
}
