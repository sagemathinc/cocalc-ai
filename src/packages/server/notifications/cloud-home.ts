/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What the owner of a VM reads about its cloud /home. On the owner's home bay.

import { withAccountRehomeWriteFence } from "@cocalc/database/postgres/account-rehome-fence";
import { createNotificationEventGraphInTransaction } from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  CLOUD_HOME_NOTICES,
  type CloudHomeNotice,
} from "@cocalc/util/cloud-home-notices";
import { fundingId } from "@cocalc/util/compute-funding";

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

function words(notice: CloudHomeNotice): { title: string; body: string } {
  const { title, body } = text(notice);
  const name = notice.vm_name.trim();
  return { title: name ? `${title}: ${name}` : title, body };
}

function text(notice: CloudHomeNotice): { title: string; body: string } {
  const { vm_name, last_good_save_at, why, waits_for, unpaid, lost, sizes } =
    notice;
  // (neither is markdown)
  const asIs = (text: string) => `\`${text.replace(/[`\s]+/g, " ").trim()}\``;
  const vm = vm_name.trim() ? `your VM ${asIs(vm_name)}` : "your VM";
  const reason = why ? ` The reason: ${asIs(why)}.` : "";
  const last = last_good_save_at
    ? `The last good save was at ${utc(last_good_save_at)}.`
    : "Nothing was ever saved.";
  const next =
    waits_for === "owner"
      ? "Please fix this on the VM. Then save it on the VM's page, or wait: CoCalc tries again once an hour."
      : waits_for === "operator"
        ? "You can't fix this yourself. CoCalc's admins have been told."
        : "CoCalc goes on trying.";
  switch (notice.kind) {
    case "save-fails":
      return {
        title: "The files of your VM aren't being saved",
        body: `The cloud /home of ${vm} isn't being saved.${reason} ${last} What changed since then is only on the VM, and is lost if its server fails. ${next} Until it works again, copy what you can't lose to your CoCalc project.`,
      };
    case "stop-waits":
      return unpaid
        ? {
            title: "Your VM will be stopped without saving",
            body: `Your account can't pay for ${vm} any more, and the last save of its /home fails.${reason} ${last} CoCalc stops the VM within an hour. Unless a save works before that, changes since the last good save can be lost. To keep it running, add credit to your account now and start the VM.`,
          }
        : {
            title: "Your VM isn't stopped yet",
            body: `${vm[0].toUpperCase()}${vm.slice(1)} is to be stopped, but the last save of its /home fails.${reason} So that nothing is lost, **the VM runs on, and you go on paying for it**. ${last} ${next} If you don't need what changed since then, you can stop the VM without that save on its page.`,
          };
    case "no-last-save":
      return {
        title:
          "If your credit runs out again today, your VM may stop without a last save",
        body: `Your account couldn't pay for ${vm} today, and CoCalc has used up the extra time that a VM gets each day to save its /home without credit. If your credit runs out again before midnight UTC, the VM may be stopped without a last save, and changes since the last good save are lost. ${last} To avoid that, add enough credit, or stop the VM while you still have some: then its /home is saved first.`,
      };
    case "changes-lost":
      return {
        title: "Changes on your VM are lost",
        body: `${
          lost!.gone
            ? `On ${utc(lost!.at)}, CoCalc found that the server of ${vm} no longer exists at the cloud provider. CoCalc didn't delete it, and there was no last save of its /home.`
            : `On ${utc(lost!.at)}, CoCalc stopped ${vm} without a last save of its /home${
                lost!.tried
                  ? ", which had failed."
                  : lost!.unpaid
                    ? ". Your account couldn't pay for the VM any more, and the extra time that a VM gets each day to save without credit was used up."
                    : "."
              }`
        } ${
          last_good_save_at
            ? `Changes after ${utc(last_good_save_at)} are lost. Everything that was saved until then is kept: if you start the VM again, it is there.`
            : "Nothing had been saved before, so nothing of that /home is left."
        } If you have questions, contact support.`,
      };
    case "larger-disk":
      return {
        title: "Your VM's next start needs a larger disk",
        body: `The last good save of the /home of ${vm} takes ${gb(sizes!.home_bytes)}. To start the VM again with it, the VM's disk needs room for ${gb(sizes!.needed_bytes)}, and it has ${gb(sizes!.room_bytes)}. The VM that runs now isn't affected. Before you start the VM the next time, choose a larger disk, or delete files that you don't need while it still runs.`,
      };
  }
}

function check(notice: CloudHomeNotice) {
  for (const id of [notice.id, notice.account_id, notice.vm_id]) {
    fundingId(id, "Notice identity");
  }
  const text = (x: unknown, most: number) =>
    typeof x === "string" && x.length <= most;
  const { sizes, last_good_save_at, why, waits_for, lost } = notice;
  const isTime = (x: unknown) =>
    typeof x === "string" && Number.isFinite(Date.parse(x));
  if (
    !CLOUD_HOME_NOTICES.includes(notice.kind) ||
    !text(notice.vm_name, 200) ||
    (why !== null && !text(why, 500)) ||
    ![null, "owner", "operator"].includes(waits_for) ||
    typeof notice.unpaid !== "boolean" ||
    (last_good_save_at !== null && !isTime(last_good_save_at)) ||
    (notice.kind === "changes-lost" &&
      (!isTime(lost?.at) ||
        typeof lost?.unpaid !== "boolean" ||
        typeof lost.tried !== "boolean")) ||
    (notice.kind === "larger-disk" &&
      ![sizes?.home_bytes, sizes?.needed_bytes, sizes?.room_bytes].every(
        Number.isFinite,
      ))
  ) {
    throw Error("Invalid cloud /home notice");
  }
}

/** The same notice again (its reply was lost) changes nothing. */
export async function receiveCloudHomeNotice(
  notice: CloudHomeNotice,
): Promise<void> {
  check(notice);
  const { id, account_id } = notice;
  await withAccountRehomeWriteFence({
    account_id,
    action: "record cloud /home notification",
    fn: async (db) => {
      const { rows } = await db.query(
        "SELECT target_account_id FROM notification_targets WHERE event_id=$1",
        [id],
      );
      if (rows.length) {
        if (
          rows.some(({ target_account_id }) => target_account_id !== account_id)
        )
          throw Error("Conflicting cloud /home notification identity");
        return;
      }
      const { title, body } = words(notice);
      const summary = {
        notice_type: "compute_cloud_home",
        severity: "warning",
        origin_label: "VMs",
        title,
        body_markdown: body,
        action_label: "View VMs",
        action_link: "/hosts?tab=vms",
        resource_id: notice.vm_id,
        resource_kind: "vm",
        cloud_home_notice: notice.kind,
      };
      const home = getConfiguredBayId();
      await createNotificationEventGraphInTransaction({
        db,
        input: {
          event_id: id,
          kind: "account_notice",
          source_bay_id: home,
          origin_kind: "system",
          payload_json: summary,
          targets: [
            {
              target_account_id: account_id,
              target_home_bay_id: home,
              dedupe_key: `cloud-home:${id}`,
              summary_json: summary,
            },
          ],
        },
      });
    },
  });
}
