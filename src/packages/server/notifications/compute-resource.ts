import { withAccountRehomeWriteFence } from "@cocalc/database/postgres/account-rehome-fence";
import { createNotificationEventGraphInTransaction } from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  COMPUTE_RESOURCE_NOTICE_REASONS,
  type ComputeResourceNotice,
} from "@cocalc/util/compute-notifications";
import { fundingId } from "@cocalc/util/compute-funding";

/** Why CoCalc stopped the VM (stop first, never delete first), what is
 * kept and billed, and how to use it again; "" for any other notice. */
export function systemStopText(
  notice: Pick<
    ComputeResourceNotice,
    "reason" | "cloud_home" | "phase" | "audience" | "course"
  >,
): string {
  const done = notice.phase !== "requested";
  // (a completed stop of a cloud-drive VM can't finish without its final
  //  save or the owner's discard, so the drive keeps its last save; a
  //  requested one is still going)
  const how = done
    ? notice.cloud_home
      ? "CoCalc stopped it; its cloud drive keeps its last save"
      : "CoCalc stopped it"
    : notice.cloud_home
      ? "CoCalc is stopping it, saving its cloud drive first"
      : "CoCalc is stopping it";
  const kept =
    "It is kept, not deleted, and its storage is still billed until you delete the VM.";
  if (notice.audience === "payer") {
    // the course's payer (the instructor): a student's VM, not theirs
    const vm = "A VM your course pays for (owned by a student)";
    switch (notice.reason) {
      case "course_funding_ended":
        return `${vm}: the course funding ended, so ${how}. It is kept, not deleted. Renew the course funding to let the student use it again. `;
      case "lease_expired":
        return `${vm} passed its deletion deadline, so ${how}. It is kept, not deleted. No action is needed from you. `;
      case "billing_unpaid":
        return `${vm}: there isn't enough credit to keep it running, so ${how}. It is kept, not deleted. Add credit to the course's payment account to let the student use it again. `;
      case "lease_expired_stop_failed":
        return `${vm} passed its deletion deadline, but CoCalc could not stop it; we're looking into it. It may still be running, and billed to the course funding until it is stopped. No action is needed from you. `;
      default:
        return "";
    }
  }
  switch (notice.reason) {
    case "lease_expired":
      return notice.course
        ? `Its deletion deadline passed, so ${how}. It is kept, not deleted. To use it again, ask your instructor (who pays for the course) or CoCalc support to extend the deadline, then start it. `
        : `Its deletion deadline passed, so ${how}. ${kept} To use it again, extend or remove the deadline, then start it. `;
    case "billing_unpaid":
      return `There isn't enough credit to keep it running, so ${how}. ${kept} Add credit, then start it. `;
    case "lease_expired_stop_failed":
      return "Its deletion deadline passed, but CoCalc could not stop it; we're looking into it. It may still be running, and its compute is billed while it runs. You can stop or delete it yourself. ";
    case "course_funding_ended":
      return `Its course funding ended, so ${how}. It is kept, not deleted. To keep using it, ask your instructor to renew the course funding, or switch it to your own payment, then start it. `;
    default:
      return "";
  }
}

/** Internal bay-service endpoint. Delivery follows account authority, while the
 * work record and all resource operations remain at the owning bay.
 */
export async function receiveComputeResourceNotice(
  notice: ComputeResourceNotice,
): Promise<void> {
  for (const id of [notice.id, notice.account_id, notice.resource_id])
    fundingId(id, "Notice identity");
  const expiring = notice.reason === "cloud_home_volume_expiring";
  if (
    !["vm", "volume", "cloud_volume"].includes(notice.resource_kind) ||
    !["stop", "delete"].includes(notice.action) ||
    !["requested", "completed"].includes(notice.phase) ||
    typeof notice.resource_name !== "string" ||
    notice.resource_name.length > 200 ||
    !Number.isFinite(Date.parse(notice.observed_at)) ||
    (notice.cloud_home != null && typeof notice.cloud_home !== "boolean") ||
    (notice.course != null && typeof notice.course !== "boolean") ||
    // the payer's copy: only of a VM stop CoCalc made, with its reason
    (notice.audience != null &&
      (notice.audience !== "payer" ||
        notice.resource_kind !== "vm" ||
        notice.action !== "stop" ||
        notice.reason == null)) ||
    (notice.resource_kind === "volume" && notice.action === "stop") ||
    (notice.reason != null &&
      !COMPUTE_RESOURCE_NOTICE_REASONS.includes(notice.reason)) ||
    // a kept cloud /home volume's expiry: only that, fully described
    (notice.resource_kind === "cloud_volume") !== expiring ||
    (expiring &&
      (notice.action !== "delete" ||
        notice.phase !== "requested" ||
        typeof notice.expires_at !== "string" ||
        !Number.isFinite(Date.parse(notice.expires_at)) ||
        !Number.isSafeInteger(notice.renew_days) ||
        notice.renew_days! < 1 ||
        notice.renew_days! > 366)) ||
    (notice.reason != null &&
      !expiring &&
      (notice.resource_kind !== "vm" || notice.action !== "stop"))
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
          : systemStopText(notice);
      const cloudHome = cloudHomeNoticeText(notice.reason);
      const detail = cloudHome
        ? cloudHome
        : notice.action === "stop"
          ? `${reason}Compute charges end after the provider confirms the stop. Storage can still incur charges until deletion.`
          : notice.resource_kind === "vm"
            ? "The VM's boot disk, installed software, and data on that disk are removed on deletion. A separate home volume has its own retention and funding policy."
            : "Data on this home volume is removed on deletion. There is no automatic VM or volume backup.";
      const expiry = expiring ? keptHomeExpiryText(notice) : undefined;
      const summary = {
        notice_type: "billing_compute_resource_lifecycle",
        title: expiry
          ? expiry.title
          : notice.reason === "cloud_home_restore_failed"
            ? `VM stopped, restoring /home failed: ${notice.resource_name}`
            : notice.reason === "lease_expired_stop_failed"
              ? `VM past its deadline could not be stopped: ${notice.resource_name}`
              : cloudHome
                ? `VM still running, /home not saved: ${notice.resource_name}`
                : `${kind} ${action}: ${notice.resource_name}`,
        severity: "warning",
        origin_label: "Compute billing",
        body_markdown: expiry
          ? expiry.body
          : cloudHome
            ? `${detail} Checked ${new Date(notice.observed_at).toISOString()}.`
            : `${kind} ${action}. ${detail} Jupyter notebooks saved in your CoCalc project are not deleted. Checked ${new Date(notice.observed_at).toISOString()}.`,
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

/** The notice for a kept cloud /home volume that expires soon. */
function keptHomeExpiryText(notice: ComputeResourceNotice): {
  title: string;
  body: string;
} {
  const expires = new Date(notice.expires_at!);
  const days = Math.max(
    1,
    Math.ceil(
      (expires.valueOf() - Date.parse(notice.observed_at)) / (24 * 3600_000),
    ),
  );
  const when = expires.toISOString().slice(0, 10);
  return {
    title: `Kept /home data is deleted in ${days} day${days === 1 ? "" : "s"}: ${notice.resource_name}`,
    body: `The /home kept from the deleted VM ${notice.resource_name} expires on ${when} (UTC). Then it is deleted: access ends at once, and its stored data is cleaned up afterward. (Kept /home no longer expires; this notice is only for an expiry set by an earlier version.) To keep it, renew it under "Kept /home data" on the VMs page (or run \`cocalc vm volume cloud renew ${notice.resource_id}\`): that keeps it ${notice.renew_days} more days from the renewal. Checked ${new Date(notice.observed_at).toISOString()}.`,
  };
}

/** The notice text for a cloud /home VM whose stop or start needs the
 * owner (no sb-cloud output: it may hold secrets). */
function cloudHomeNoticeText(
  reason: ComputeResourceNotice["reason"],
): string | undefined {
  const keep =
    'The VM keeps running, and is billed, so nothing is lost. Open the VM to see the error. When you accept losing the changes since the last save, choose "Stop and discard unsaved changes".';
  switch (reason) {
    case "cloud_home_save_failing":
      return `A stop was requested, but saving /home before stopping kept failing for 30 minutes. It is still retried. ${keep}`;
    case "cloud_home_save_stale":
      return `A stop was requested, but /home was saved from somewhere else meanwhile, so this VM's copy was not saved over it. ${keep}`;
    case "cloud_home_save_blocked":
      return `A stop was requested, but /home can't be saved safely until an operator checks it. ${keep}`;
    case "cloud_home_restore_failed":
      return "Restoring /home failed when the VM started, so the VM was stopped instead of running with an empty /home (it isn't billed while stopped). Start it again to retry; if it keeps failing, contact support.";
  }
  return undefined;
}
