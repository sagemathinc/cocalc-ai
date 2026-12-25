import { withAccountRehomeWriteFence } from "@cocalc/database/postgres/account-rehome-fence";
import { createNotificationEventGraphInTransaction } from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type {
  CloudDriveCost,
  ComputeResourceNotice,
  ComputeResourceReceipt,
} from "@cocalc/util/compute-notifications";
import { fundingId } from "@cocalc/util/compute-funding";
import {
  NO_FUNDING_REASONS,
  type NoFundingReason,
} from "@cocalc/util/compute-unfunded-deletion";

const DAY_MS = 24 * 60 * 60_000;

const HOW_TO_PAY: { [reason in NoFundingReason]: string } = {
  membership:
    "renew or upgrade your membership (it doesn't include paying for VMs this way now)",
  balance: "add credit to your account",
  payment: "add a payment method and turn on automatic billing",
  limit:
    "wait until your membership's spending limit for VMs, which is used up now, frees up (if that is too late, upgrade your membership or contact support)",
};

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const driveCost = ({ gb, usd_per_month }: CloudDriveCost) =>
  `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB, ${
    usd_per_month < 0.01
      ? "less than $0.01"
      : `about $${usd_per_month.toFixed(2)}`
  } a month`;

/** Its owner's account can't pay for it, and CoCalc keeps it until delete_at. */
function scheduledDeletion(notice: ComputeResourceNotice, delete_at: string) {
  const { resource_kind, resource_name, cloud_drive } = notice;
  const vm = resource_kind === "vm";
  const kind = vm ? "VM" : "home volume";
  const date = utc(delete_at);
  const pay = notice.no_funding!.map((reason) => HOW_TO_PAY[reason]);
  if (cloud_drive) {
    return {
      title: `VM and its cloud drive will be deleted: ${resource_name}`,
      body_markdown: `Your account can't pay for the cloud drive of your VM "${resource_name}" now. CoCalc keeps the VM and its drive until ${date} and then deletes both, with all files in \`/home/user\`. There is no other copy of them. Files in your CoCalc project are not deleted.\n\nTo keep them, before then ${pay.join(", and ")}. Nothing is deleted once your account can pay for it again. Until then the drive is still charged to your account: ${driveCost(cloud_drive)}. If you don't need the files, delete the VM together with its drive, and the charge ends at once. If you can't do this in time and need the data, contact support.`,
    };
  }
  return {
    title: `${vm ? "VM" : "Home volume"} will be deleted: ${resource_name}`,
    body_markdown: `Your account can't pay for ${vm ? "the disk of your VM" : "your home volume"} "${resource_name}" now. CoCalc keeps it until ${date} and then deletes it with everything on it. There is no automatic backup. ${
      vm
        ? "A separate home volume isn't deleted with the VM."
        : "If it is attached to a VM then, it is deleted once it isn't any more."
    } Files in your CoCalc project are not deleted.\n\nTo keep the ${kind}, before then ${pay.join(", and ")}. It isn't deleted once your account can pay for it again. Until then its storage is still charged to your account. If you can't do this in time and need the data, contact support.`,
  };
}

/** Its owner's account can't pay for it, and CoCalc doesn't delete it for that now. */
function unpaid({
  resource_kind,
  resource_name,
  no_funding,
  cloud_drive,
}: ComputeResourceNotice) {
  const vm = resource_kind === "vm";
  const kind = vm ? "VM" : "home volume";
  const pay = no_funding!.map((reason) => HOW_TO_PAY[reason]);
  if (cloud_drive) {
    return {
      title: `The cloud drive of a VM isn't paid for: ${resource_name}`,
      body_markdown: `Your account can't pay for the cloud drive of your VM "${resource_name}" now. It is still charged to your account: ${driveCost(cloud_drive)}.\n\nTo keep the VM and its files, ${pay.join(", and ")}. If you don't need them any more, delete the VM together with its drive: that ends the charge.`,
    };
  }
  return {
    title: `${vm ? "VM" : "Home volume"} isn't paid for: ${resource_name}`,
    body_markdown: `Your account can't pay for ${vm ? "the disk of your VM" : "your home volume"} "${resource_name}" now. Its storage is still charged to your account.\n\nTo keep the ${kind}, ${pay.join(", and ")}. If you don't need it any more, delete it: that ends the charge.`,
  };
}

/** A course can't pay for a disk, and CoCalc keeps it until delete_at. */
function courseDeletion(
  notice: ComputeResourceNotice,
  delete_at: string,
  kind: string,
) {
  const date = utc(delete_at);
  const add =
    "add credit to the course allowance that paid for it, if that allowance is still open. It has to cover the disk for the whole time that CoCalc keeps disks (normally 30 days)";
  if (notice.no_reservation) {
    const rest = `Nobody was charged for it, and it can't be started, used or moved to other funding. CoCalc keeps it until ${date} and then deletes it with everything on it. There is no automatic backup.`;
    return notice.recipient === "instructor"
      ? {
          title: `${kind} of a student will be deleted: ${notice.resource_name}`,
          body_markdown: `The course funding of a student's ${kind}, "${notice.resource_name}", was never set up completely. ${rest} CoCalc sends the student this notice too. If its data is needed, contact support before then.`,
        }
      : {
          title: `${kind} will be deleted: ${notice.resource_name}`,
          body_markdown: `The course funding of your ${kind} "${notice.resource_name}" was never set up completely. ${rest} If you need its data, contact support before then. Files in your CoCalc project are not deleted.`,
        };
  }
  return notice.recipient === "instructor"
    ? {
        title: `${kind} of a student will be deleted: ${notice.resource_name}`,
        body_markdown: `Your course can no longer pay for the disk of a student's ${kind}, "${notice.resource_name}". CoCalc keeps it until ${date} and then deletes it. You are not charged for this time. To keep it, you can ${add}. If the credit covers only some of your course's disks, all of them get this notice: those with the earliest date are deleted first, and then the credit can be enough for the others. One that can't be deleted at its date, for example because it is attached to a VM, doesn't hold up the others: they are deleted at their own dates. CoCalc sends the student this notice too. They can move it to personal funding or copy the data out.`,
      }
    : {
        title: `${kind} will be deleted: ${notice.resource_name}`,
        body_markdown: `Your course can no longer pay for the disk of your ${kind} "${notice.resource_name}". CoCalc keeps it until ${date} and then deletes it with everything on it. You are not charged for this time. There is no automatic backup. To keep your data, do one of these before then: move it to your own funding (only you can do that; nothing is charged to you otherwise), copy the data out while it has funding, or ask your instructor to ${add}. Files in your CoCalc project are not deleted.`,
      };
}

const hasReasons = ({ no_funding }: ComputeResourceNotice) =>
  Array.isArray(no_funding) &&
  no_funding.length > 0 &&
  no_funding.every((reason) => NO_FUNDING_REASONS.includes(reason));

/** Internal bay-service endpoint. Delivery follows account authority, while the
 * work record and all resource operations remain at the owning bay.
 *
 * A scheduled deletion gets its date here, where its owner can see it: the time that
 * it is kept begins when the notice is stored, however long it took to get here. The
 * same notice again (its reply was lost) has the same answer. (Only a course's disk
 * comes with its date: course-retention.ts.)
 */
export async function receiveComputeResourceNotice(
  notice: ComputeResourceNotice,
): Promise<ComputeResourceReceipt | undefined> {
  for (const id of [notice.id, notice.account_id, notice.resource_id])
    fundingId(id, "Notice identity");
  if (
    !["vm", "volume"].includes(notice.resource_kind) ||
    !["stop", "delete"].includes(notice.action) ||
    !["requested", "completed", "scheduled", "unpaid"].includes(notice.phase) ||
    (notice.phase === "scheduled"
      ? notice.action !== "delete" ||
        notice.reason != null ||
        (notice.recipient != null
          ? !["student", "instructor"].includes(notice.recipient) ||
            !Number.isFinite(Date.parse(notice.delete_at ?? "")) ||
            notice.keep_days != null ||
            notice.no_funding != null
          : notice.no_reservation != null ||
            !(Number.isFinite(notice.keep_days) && notice.keep_days! > 0) ||
            (notice.delete_at != null &&
              !Number.isFinite(Date.parse(notice.delete_at))) ||
            !hasReasons(notice))
      : notice.delete_at != null ||
        notice.keep_days != null ||
        (notice.phase === "unpaid"
          ? notice.action !== "delete" ||
            notice.reason != null ||
            !hasReasons(notice)
          : notice.no_funding != null) ||
        notice.recipient != null ||
        notice.no_reservation != null) ||
    typeof notice.resource_name !== "string" ||
    notice.resource_name.length > 200 ||
    !Number.isFinite(Date.parse(notice.observed_at)) ||
    (notice.cloud_drive != null &&
      (notice.resource_kind !== "vm" ||
        notice.recipient != null ||
        ![notice.cloud_drive.gb, notice.cloud_drive.usd_per_month].every(
          (n) => Number.isFinite(n) && n >= 0,
        ))) ||
    (notice.cloud_drive_is != null &&
      (!["deleted", "kept"].includes(notice.cloud_drive_is) ||
        notice.resource_kind !== "vm" ||
        notice.action !== "delete" ||
        !["requested", "completed"].includes(notice.phase))) ||
    (notice.resource_kind === "volume" && notice.action === "stop") ||
    (notice.reason != null &&
      notice.reason !== "no_funding" &&
      (notice.reason !== "spot_price_above_max" ||
        notice.resource_kind !== "vm" ||
        notice.action !== "stop"))
  )
    throw Error("Invalid resource notice");
  return await withAccountRehomeWriteFence({
    account_id: notice.account_id,
    action: "record compute notification",
    fn: async (db) => {
      const existing = await db.query(
        `SELECT t.target_account_id, e.created_at, e.payload_json->>'delete_at' AS delete_at
           FROM notification_targets t JOIN notification_events e USING (event_id)
          WHERE t.event_id=$1`,
        [notice.id],
      );
      if (existing.rows.length) {
        if (
          existing.rows.length !== 1 ||
          existing.rows[0].target_account_id !== notice.account_id
        )
          throw Error("Conflicting resource notification identity");
        const { created_at, delete_at } = existing.rows[0];
        return notice.phase === "scheduled" || notice.phase === "unpaid"
          ? {
              delivered_at: new Date(created_at).toISOString(),
              ...(delete_at ? { delete_at } : {}),
            }
          : undefined;
      }
      // (after any wait above, right before it is stored)
      const now = Date.now();
      const delete_at =
        notice.phase === "scheduled"
          ? new Date(
              notice.recipient
                ? notice.delete_at!
                : Math.max(
                    now + notice.keep_days! * DAY_MS,
                    notice.delete_at ? Date.parse(notice.delete_at) : 0,
                  ),
            ).toISOString()
          : undefined;
      const kind = notice.resource_kind === "vm" ? "VM" : "Home volume";
      const completed = notice.phase === "completed";
      const action =
        notice.action === "stop"
          ? completed
            ? "stopped"
            : "stop requested"
          : completed
            ? "deleted"
            : "deletion requested";
      const reason =
        notice.reason === "spot_price_above_max"
          ? "Nebius's spot price rose above this Spot VM's price cap, so Nebius stopped it. Start it again when the price is back under the cap, or switch it to Standard (never stopped for price). "
          : notice.reason === "no_funding"
            ? "Your account couldn't pay for it any more. "
            : "";
      const { cloud_drive, cloud_drive_is } = notice;
      const detail =
        notice.action === "stop"
          ? cloud_drive
            ? `Its files in \`/home/user\` are on its cloud drive, which is still charged to your account: ${driveCost(cloud_drive)}. To end that, delete the VM together with its drive.`
            : `Compute charges end after the provider confirms the stop. Storage can still incur charges until deletion.`
          : cloud_drive_is === "deleted"
            ? "Its cloud drive is deleted with it, with all files in `/home/user`."
            : cloud_drive_is === "kept"
              ? "Its cloud drive with the files in `/home/user` is kept, but no other VM can use it. If you need these files, or want them deleted, contact support."
              : notice.resource_kind === "vm"
                ? "The VM's boot disk, installed software, and data on that disk are removed on deletion. A separate home volume has its own retention and funding policy."
                : "Data on this home volume is removed on deletion. There is no automatic VM or volume backup.";
      const summary = {
        notice_type: "billing_compute_resource_lifecycle",
        severity: "warning",
        origin_label: "Compute billing",
        ...(delete_at
          ? {
              ...(notice.recipient
                ? courseDeletion(notice, delete_at, kind)
                : scheduledDeletion(notice, delete_at)),
              delete_at,
            }
          : notice.phase === "unpaid"
            ? unpaid(notice)
            : {
                title: `${kind} ${action}: ${notice.resource_name}`,
                body_markdown: `${kind} ${action}. ${reason}${detail} Jupyter notebooks saved in your CoCalc project are not deleted. Checked ${new Date(notice.observed_at).toISOString()}.`,
              }),
        // (an instructor has no page with the disks of students)
        ...(notice.recipient === "instructor"
          ? {}
          : {
              action_label: "View compute",
              action_link: "/hosts?tab=vms",
            }),
        resource_id: notice.resource_id,
        resource_kind: notice.resource_kind,
        lifecycle_action: notice.action,
        lifecycle_phase: notice.phase,
      };
      await createNotificationEventGraphInTransaction({
        db,
        input: {
          event_id: notice.id,
          kind: "account_notice",
          source_bay_id: getConfiguredBayId(),
          origin_kind: "system",
          payload_json: summary,
          created_at: new Date(now),
          targets: [
            {
              target_account_id: notice.account_id,
              target_home_bay_id: getConfiguredBayId(),
              dedupe_key: `compute-resource:${notice.id}`,
              summary_json: summary,
            },
          ],
        },
      });
      return delete_at || notice.phase === "unpaid"
        ? {
            delivered_at: new Date(now).toISOString(),
            ...(delete_at ? { delete_at } : {}),
          }
        : undefined;
    },
  });
}
