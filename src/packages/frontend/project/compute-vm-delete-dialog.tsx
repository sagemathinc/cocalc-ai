/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The confirmation for deleting a managed VM. A VM whose /home is in cloud
// storage (its cloud drive) says plainly that deleting the VM deletes the
// drive, permanently (William, Dec 18 2026: there is no "Keep /home" for
// cloud drives any more; to keep /home, stop the VM instead). The server
// requires that explicit "delete" (cloud_home: "delete").

import { Modal, Typography } from "antd";
import { useState } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { CLOUD_HOME_STORAGE_PRICE_TEXT } from "@cocalc/util/compute-cloud-home";
import { CloudDriveBackupNote } from "./compute-vm-cloud-drive";
import { vmHasCloudHome } from "./compute-vm-providers";

const { Paragraph, Text } = Typography;

/** What happens to a cloud drive when its VM is deleted: always deleted. */
export type CloudHomeOnDelete = "delete";

export const VM_DELETE_TEXT =
  "Your notebooks and saved outputs in your CoCalc project remain. This deletes the VM and its boot disk, including installed software and data not copied elsewhere. VM files are not automatically backed up.";

/** Only for a VM with a provider home volume (not cloud /home). */
export const HOME_VOLUME_RETAINED_TEXT =
  "Its attached home volume is retained and billed independently.";

export const CLOUD_HOME_DELETE_TEXT = `Deleting this VM also deletes its cloud drive (/home). Deleting the drive is permanent and can't be undone: you lose access immediately. CoCalc removes its key from the live database and cleans up the stored data afterward. Storage is billed through the day you request deletion (${CLOUD_HOME_STORAGE_PRICE_TEXT}). Cleanup adds no charge.`;

export const CLOUD_HOME_STOP_INSTEAD_TEXT =
  "To keep /home, stop the VM instead of deleting it: a stopped VM keeps its cloud drive and can start again on any machine, provider or region.";

export default function ComputeVmDeleteDialog({
  vm,
  onCancel,
  onDelete,
  projectId,
}: {
  /** for the docs link (the project's docs panel; else the app's) */
  projectId?: string;
  /** the VM to delete; no dialog when undefined */
  vm?: Pick<
    ComputeVm,
    "name" | "state" | "desired_state" | "home_volume_id" | "metadata"
  >;
  onCancel: () => void;
  onDelete: (cloudHome?: CloudHomeOnDelete) => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const cloudHome = !!vm && vmHasCloudHome(vm);

  return (
    <Modal
      open={!!vm}
      title={vm ? `Delete ${vm.name}?` : undefined}
      okText={cloudHome ? "Delete VM and drive" : "Delete VM"}
      okButtonProps={{ danger: true }}
      confirmLoading={busy}
      onCancel={onCancel}
      onOk={async () => {
        setBusy(true);
        try {
          await onDelete(cloudHome ? "delete" : undefined);
        } finally {
          setBusy(false);
        }
      }}
      destroyOnHidden
    >
      <Paragraph>
        {VM_DELETE_TEXT}
        {vm?.home_volume_id ? ` ${HOME_VOLUME_RETAINED_TEXT}` : ""}
      </Paragraph>
      {cloudHome && (
        <>
          <Paragraph>
            <Text strong>{CLOUD_HOME_DELETE_TEXT}</Text>
          </Paragraph>
          <Paragraph>{CLOUD_HOME_STOP_INSTEAD_TEXT}</Paragraph>
          <Paragraph type="secondary">
            <CloudDriveBackupNote projectId={projectId} />
          </Paragraph>
        </>
      )}
    </Modal>
  );
}
