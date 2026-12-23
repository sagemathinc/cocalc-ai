import { withAccountRehomeWriteFence } from "@cocalc/database/postgres/account-rehome-fence";
import { createNotificationEventGraphInTransaction } from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type { ComputeResourceNotice } from "@cocalc/util/compute-notifications";
import { fundingId } from "@cocalc/util/compute-funding";

/** A course can't pay for a disk, and CoCalc keeps it until delete_at. */
function scheduledDeletion(notice: ComputeResourceNotice, kind: string) {
  const date = `${new Date(notice.delete_at!).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const add =
    "add credit to the course allowance that paid for it, if that allowance is still open. It has to cover the disk for the whole time that CoCalc keeps disks (normally 30 days)";
  const action = {
    action_label: "View compute",
    action_link: "/hosts?tab=vms",
  };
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
          ...action,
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
        ...action,
      };
}

/** Internal bay-service endpoint. Delivery follows account authority, while the
 * work record and all resource operations remain at the owning bay.
 */
export async function receiveComputeResourceNotice(
  notice: ComputeResourceNotice,
): Promise<void> {
  for (const id of [notice.id, notice.account_id, notice.resource_id])
    fundingId(id, "Notice identity");
  if (
    !["vm", "volume"].includes(notice.resource_kind) ||
    !["stop", "delete"].includes(notice.action) ||
    !["requested", "completed", "scheduled"].includes(notice.phase) ||
    (notice.phase === "scheduled"
      ? notice.action !== "delete" ||
        !Number.isFinite(Date.parse(notice.delete_at ?? "")) ||
        !["student", "instructor"].includes(notice.recipient ?? "")
      : notice.delete_at != null ||
        notice.recipient != null ||
        notice.no_reservation != null) ||
    typeof notice.resource_name !== "string" ||
    notice.resource_name.length > 200 ||
    !Number.isFinite(Date.parse(notice.observed_at)) ||
    (notice.resource_kind === "volume" && notice.action === "stop") ||
    (notice.reason != null &&
      (notice.reason !== "spot_price_above_max" ||
        notice.resource_kind !== "vm" ||
        notice.action !== "stop"))
  )
    throw Error("Invalid resource notice");
  await withAccountRehomeWriteFence({
    account_id: notice.account_id,
    action: "record compute notification",
    fn: async (db) => {
      const existing = await db.query(
        "SELECT target_account_id FROM notification_targets WHERE event_id=$1",
        [notice.id],
      );
      if (existing.rows.length) {
        if (
          existing.rows.length !== 1 ||
          existing.rows[0].target_account_id !== notice.account_id
        )
          throw Error("Conflicting resource notification identity");
        return;
      }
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
          : "";
      const detail =
        notice.action === "stop"
          ? `${reason}Compute charges end after the provider confirms the stop. Storage can still incur charges until deletion.`
          : notice.resource_kind === "vm"
            ? "The VM's boot disk, installed software, and data on that disk are removed on deletion. A separate home volume has its own retention and funding policy."
            : "Data on this home volume is removed on deletion. There is no automatic VM or volume backup.";
      const summary = {
        notice_type: "billing_compute_resource_lifecycle",
        severity: "warning",
        origin_label: "Compute billing",
        ...(notice.phase === "scheduled"
          ? scheduledDeletion(notice, kind)
          : {
              title: `${kind} ${action}: ${notice.resource_name}`,
              body_markdown: `${kind} ${action}. ${detail} Jupyter notebooks saved in your CoCalc project are not deleted. Checked ${new Date(notice.observed_at).toISOString()}.`,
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
    },
  });
}
