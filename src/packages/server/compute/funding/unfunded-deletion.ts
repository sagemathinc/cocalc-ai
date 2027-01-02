/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped VM or a home volume that its owner's account can't pay for is deleted
// some days after its owner was told. The time begins with the first notice, there is
// another one 7 days and 1 day before (if they fit), and nothing is deleted before
// each of them was delivered. A late notice moves the date.
//
// An admin can turn that off (compute_vm_unfunded_deletion). Then its owner gets one
// notice without a date. What began under another value of that setting doesn't count
// (countsNow): turned on again, all of it begins anew.

import { v5 as uuidv5 } from "uuid";
import { getLogger } from "@cocalc/backend/logger";
import adminAlert from "@cocalc/server/messages/admin-alert";
import type { CloudDriveCost } from "@cocalc/util/compute-notifications";
import type {
  NoFundingReason,
  UnfundedDeletion,
} from "@cocalc/util/compute-unfunded-deletion";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { sendComputeResourceNotice } from "./resource-notices";

const logger = getLogger("compute:funding:unfunded-deletion");

const DAY_MS = 24 * 60 * 60_000;
const NOTICES = [
  { name: "start", days: 0 },
  { name: "week", days: 7 },
  { name: "day", days: 1 },
] as const;
// Not before the 5-hour spending window has passed: that frees up by itself.
const FIRST_NOTICE_AFTER_MS = 6 * 60 * 60_000;
const RETRY_MS = 60_000;
/** An admin is told if an owner can't be told, or their account can't be read, for
 * so long: it is kept, at the site's cost. */
export const UNTOLD_ALERT_MS = 3 * DAY_MS;

const nextNotice = ({ days, notices, switched_on }: UnfundedDeletion) =>
  NOTICES.slice(0, switched_on === null ? 1 : undefined).find(
    (notice) => notice.days < days && !notices[notice.name]?.delivered_at,
  );

const countsNow = (
  deletion: UnfundedDeletion | undefined,
  switched_on: string | null,
) =>
  (deletion?.switched_on === undefined ? "" : deletion.switched_on) ===
  switched_on;

/** It isn't turned off, each notice was delivered, and the date is there. */
export function unfundedDeletionIsDue(
  deletion: UnfundedDeletion | undefined,
  switched_on: string | null,
): boolean {
  return (
    switched_on !== null &&
    !!deletion?.delete_at &&
    countsNow(deletion, switched_on) &&
    !nextNotice(deletion) &&
    Date.now() >= Date.parse(deletion.delete_at)
  );
}

/** The notice that is to be sent now, if any. */
function noticeToSend(deletion: UnfundedDeletion) {
  const notice = nextNotice(deletion);
  if (!notice) return;
  const now = Date.now();
  const { delete_at, notices } = deletion;
  if (
    delete_at
      ? Date.parse(delete_at) - now > notice.days * DAY_MS
      : notice.name !== "start"
  )
    return;
  const before = notices[notice.name];
  if (before && now - Date.parse(before.tried_at) < RETRY_MS) return;
  return notice;
}

/** Sends the next notice if it is time. One that doesn't count any more is replaced, with
 * its date. Returns the deletion as it is stored then. */
export async function advanceUnfundedDeletion({
  kind,
  resource,
  since,
  days,
  switched_on,
  reasons,
  cloud_drive,
  deletion: found,
  change,
}: {
  kind: "vm" | "volume";
  resource: Pick<
    ComputeVmRow | ComputeVolumeRow,
    "id" | "name" | "owner_account_id"
  >;
  /** since when it can't be paid */
  since: string;
  /** from the first notice to the deletion */
  days: number;
  /** ComputeVmConfig.unfunded_deletion */
  switched_on: string | null;
  reasons: NoFundingReason[];
  /** of a VM that has its /home there: it is deleted with the VM */
  cloud_drive?: CloudDriveCost;
  deletion: UnfundedDeletion | undefined;
  /** Changes the deletion as it is stored now (on the locked row, so that no hub
   * undoes what another one has stored). Returns what is stored then: undefined if
   * that is nothing, or it isn't the same time without funding any more. */
  change: (
    next: (
      current: UnfundedDeletion | undefined,
    ) => UnfundedDeletion | undefined,
  ) => Promise<UnfundedDeletion | undefined>;
}): Promise<UnfundedDeletion | undefined> {
  const now = Date.now();
  const counted = (deletion: UnfundedDeletion | undefined) =>
    countsNow(deletion, switched_on) ? deletion : undefined;
  const deletion = counted(found);
  if (!found && now - Date.parse(since) < FIRST_NOTICE_AFTER_MS) return;
  const none: UnfundedDeletion = {
    days,
    notices: {},
    ...(switched_on === "" ? {} : { switched_on }),
  };
  const notice = noticeToSend(deletion ?? none);
  if (!notice) return deletion;
  const { name } = notice;
  const tried_at = new Date(now).toISOString();
  // (stored before it is sent, and only one hub sends it)
  const stored = await change((row) => {
    const current = counted(row) ?? none;
    return noticeToSend(current)?.name === name
      ? {
          ...current,
          notices: {
            ...current.notices,
            [name]: {
              sent_at: current.notices[name]?.sent_at ?? tried_at,
              tried_at,
            },
          },
        }
      : undefined;
  });
  if (!stored) return;
  try {
    const receipt = await sendComputeResourceNotice({
      // the same for each try, so that it is shown once, and another one each time that
      // it begins anew
      id: uuidv5(
        `unfunded-deletion:${since}:${name}${switched_on === "" ? "" : `:${switched_on}`}`,
        resource.id,
      ),
      account_id: resource.owner_account_id,
      resource_id: resource.id,
      resource_kind: kind,
      resource_name: resource.name.slice(0, 200),
      action: "delete",
      no_funding: reasons,
      ...(cloud_drive ? { cloud_drive } : {}),
      ...(switched_on === null
        ? { phase: "unpaid" }
        : {
            phase: "scheduled",
            keep_days: notice.days || stored.days,
            ...(stored.delete_at ? { delete_at: stored.delete_at } : {}),
          }),
      observed_at: tried_at,
    });
    const told = Date.parse(receipt?.delete_at ?? "");
    if (
      !receipt?.delivered_at ||
      (switched_on !== null && !Number.isFinite(told))
    )
      throw Error("the owner's home bay didn't say what it told them");
    return await change((row) => {
      const current = counted(row);
      return (
        current && {
          ...current,
          ...(switched_on === null
            ? {}
            : {
                delete_at: new Date(
                  Math.max(told, Date.parse(current.delete_at ?? "") || 0),
                ).toISOString(),
              }),
          notices: {
            ...current.notices,
            [name]: {
              ...(current.notices[name] ?? stored.notices[name]!),
              delivered_at: receipt.delivered_at,
            },
          },
        }
      );
    });
  } catch (err) {
    logger.warn("the owner isn't told yet that an unfunded disk is deleted", {
      kind,
      id: resource.id,
      notice: name,
      err,
    });
    const { sent_at } = stored.notices[name]!;
    if (now - Date.parse(sent_at) >= UNTOLD_ALERT_MS)
      void adminAlert({
        subject: `An owner can't be told that their ${kind === "vm" ? "VM" : "home volume"} will be deleted: ${resource.id}`,
        body: `Account ${resource.owner_account_id} can't pay for it since ${since}. The "${name}" notice can't be delivered since ${sent_at}: ${err}. It is kept, at the site's risk, until that works.`,
        dedupMinutes: 24 * 60,
        dedupBySubject: true,
      });
    return stored;
  }
}
