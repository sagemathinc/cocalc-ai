import { withAccountRehomeWriteFence } from "@cocalc/database/postgres/account-rehome-fence";
import { createNotificationEventGraphInTransaction } from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type { ComputeResourceNotice } from "@cocalc/util/compute-notifications";
import { fundingId } from "@cocalc/util/compute-funding";
import {
  NO_FUNDING_REASONS,
  type NoFundingReason,
} from "@cocalc/util/compute-unfunded-deletion";

const HOW_TO_PAY: { [reason in NoFundingReason]: string } = {
  membership:
    "renew or upgrade your membership (it doesn't include paying for VMs this way now)",
  balance: "add credit to your account",
  payment: "add a payment method and turn on automatic billing",
  limit:
    "wait until your membership's spending limit for VMs, which is used up now, frees up (if that is too late, upgrade your membership or contact support)",
};

/** Its owner's account can't pay for it, and CoCalc keeps it until delete_at. */
function scheduledDeletion(notice: ComputeResourceNotice) {
  const { resource_kind, resource_name } = notice;
  const vm = resource_kind === "vm";
  const kind = vm ? "VM" : "home volume";
  const date = `${new Date(notice.delete_at!).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const pay = notice.no_funding!.map((reason) => HOW_TO_PAY[reason]);
  return {
    title: `${vm ? "VM" : "Home volume"} will be deleted: ${resource_name}`,
    body_markdown: `Your account can't pay for ${vm ? "the disk of your VM" : "your home volume"} "${resource_name}" now. CoCalc keeps it until ${date} and then deletes it with everything on it. There is no automatic backup. ${
      vm
        ? "A separate home volume isn't deleted with the VM."
        : "If it is attached to a VM then, it is deleted once it isn't any more."
    } Files in your CoCalc project are not deleted.\n\nTo keep the ${kind}, before then ${pay.join(", and ")}. It isn't deleted once your account can pay for it again. Until then its storage is still charged to your account. If you can't do this in time and need the data, contact support.`,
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
        notice.reason != null ||
        !Number.isFinite(Date.parse(notice.delete_at ?? "")) ||
        !Array.isArray(notice.no_funding) ||
        !notice.no_funding.length ||
        !notice.no_funding.every((x) => NO_FUNDING_REASONS.includes(x))
      : notice.delete_at != null || notice.no_funding != null) ||
    typeof notice.resource_name !== "string" ||
    notice.resource_name.length > 200 ||
    !Number.isFinite(Date.parse(notice.observed_at)) ||
    (notice.resource_kind === "volume" && notice.action === "stop") ||
    (notice.reason != null &&
      notice.reason !== "no_funding" &&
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
          : notice.reason === "no_funding"
            ? "Your account couldn't pay for it any more. "
            : "";
      const detail =
        notice.action === "stop"
          ? `Compute charges end after the provider confirms the stop. Storage can still incur charges until deletion.`
          : notice.resource_kind === "vm"
            ? "The VM's boot disk, installed software, and data on that disk are removed on deletion. A separate home volume has its own retention and funding policy."
            : "Data on this home volume is removed on deletion. There is no automatic VM or volume backup.";
      const summary = {
        notice_type: "billing_compute_resource_lifecycle",
        severity: "warning",
        origin_label: "Compute billing",
        ...(notice.phase === "scheduled"
          ? scheduledDeletion(notice)
          : {
              title: `${kind} ${action}: ${notice.resource_name}`,
              body_markdown: `${kind} ${action}. ${reason}${detail} Jupyter notebooks saved in your CoCalc project are not deleted. Checked ${new Date(notice.observed_at).toISOString()}.`,
            }),
        action_label: "View compute",
        action_link: "/hosts?tab=vms",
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
