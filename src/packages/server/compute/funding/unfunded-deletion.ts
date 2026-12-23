/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped VM or a home volume that its owner's account can't pay for is deleted
// some days after its owner was told. The time begins with the first notice, there is
// another one 7 days and 1 day before (if they fit), and nothing is deleted before
// each of them was delivered. A late notice moves the date.

import { v5 as uuidv5 } from "uuid";
import { getLogger } from "@cocalc/backend/logger";
import adminAlert from "@cocalc/server/messages/admin-alert";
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
const ALERT_AFTER_MS = 3 * DAY_MS;

/** Sends the next notice if it is time. `due` if it can be deleted now. The caller
 * stores the deletion as part of the resource's enforcement: nothing is sent that
 * isn't stored before. */
export async function advanceUnfundedDeletion({
  kind,
  resource,
  since,
  days,
  reasons,
  deletion,
  store,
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
  reasons: NoFundingReason[];
  deletion: UnfundedDeletion | undefined;
  /** false if the resource has changed: then nothing is sent */
  store: (deletion: UnfundedDeletion) => Promise<boolean>;
}): Promise<{ due: boolean; delete_at?: string }> {
  const now = Date.now();
  const iso = (time: number) => new Date(time).toISOString();
  if (!deletion && now - Date.parse(since) < FIRST_NOTICE_AFTER_MS)
    return { due: false };
  const required = NOTICES.filter(
    (notice) => notice.days < (deletion?.days ?? days),
  );
  const notice = required.find(
    ({ name }) => !deletion?.notices[name]?.delivered_at,
  );
  if (!notice) {
    // (each notice left as many days as it has to, see delete_at below)
    const { delete_at } = deletion!;
    return { delete_at, due: now >= Date.parse(delete_at) };
  }
  const { name } = notice;
  const before = deletion?.notices[name];
  if (
    (name !== "start" &&
      Date.parse(deletion!.delete_at) - now > notice.days * DAY_MS) ||
    (before && now - Date.parse(before.tried_at) < RETRY_MS)
  )
    return { due: false, delete_at: deletion?.delete_at };
  const next: UnfundedDeletion = {
    days: deletion?.days ?? days,
    delete_at:
      name === "start"
        ? iso(now + (deletion?.days ?? days) * DAY_MS)
        : iso(
            Math.max(
              Date.parse(deletion!.delete_at),
              now + notice.days * DAY_MS,
            ),
          ),
    notices: {
      ...deletion?.notices,
      [name]: { sent_at: before?.sent_at ?? iso(now), tried_at: iso(now) },
    },
  };
  const { delete_at } = next;
  if (!(await store(next))) return { due: false };
  try {
    await sendComputeResourceNotice({
      // the same for each try, so that it is shown once
      id: uuidv5(`unfunded-deletion:${since}:${name}`, resource.id),
      account_id: resource.owner_account_id,
      resource_id: resource.id,
      resource_kind: kind,
      resource_name: resource.name.slice(0, 200),
      action: "delete",
      phase: "scheduled",
      delete_at,
      no_funding: reasons,
      observed_at: iso(now),
    });
  } catch (err) {
    logger.warn("the owner isn't told yet that an unfunded disk is deleted", {
      kind,
      id: resource.id,
      notice: name,
      err,
    });
    const { sent_at } = next.notices[name]!;
    if (now - Date.parse(sent_at) >= ALERT_AFTER_MS)
      void adminAlert({
        subject: `An owner can't be told that their ${kind === "vm" ? "VM" : "home volume"} will be deleted: ${resource.id}`,
        body: `Account ${resource.owner_account_id} can't pay for it since ${since}. The "${name}" notice can't be delivered since ${sent_at}: ${err}. It is kept, at the site's risk, until that works.`,
        dedupMinutes: 24 * 60,
        dedupBySubject: true,
      });
    return { due: false, delete_at };
  }
  await store({
    ...next,
    notices: {
      ...next.notices,
      [name]: { ...next.notices[name]!, delivered_at: iso(Date.now()) },
    },
  });
  return { due: false, delete_at };
}
