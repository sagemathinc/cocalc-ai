/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The confirmation for deleting a managed VM. A VM whose /home is in cloud
// storage also asks what happens to it, and always says (the server requires
// the owner's explicit choice): deleted with the VM (the default selection;
// its key is deleted at once, the stored bytes afterwards), or kept under
// "Kept /home data" (a running VM's /home is saved first; if that save fails
// the deletion is refused).

import { Modal, Radio, Space, Typography } from "antd";
import { useEffect, useId, useState } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  CLOUD_HOME_STORAGE_PRICE_TEXT,
  formatStorageMonthly,
  formatStoredBytes,
} from "@cocalc/util/compute-cloud-home";
import { CloudDriveBackupNote } from "./compute-vm-cloud-drive";
import { vmHasCloudHome } from "./compute-vm-providers";

const { Paragraph, Text } = Typography;

export type CloudHomeOnDelete = "delete" | "keep";

export const VM_DELETE_TEXT =
  "Your notebooks and saved outputs in your CoCalc project remain. This deletes the VM and its boot disk, including installed software and data not copied elsewhere. VM files are not automatically backed up.";

/** Only for a VM with a provider home volume (not cloud /home). */
export const HOME_VOLUME_RETAINED_TEXT =
  "Its attached home volume is retained and billed independently.";

export const CLOUD_HOME_DELETE_TEXT = `Deleting this VM also deletes its /home in cloud storage. Deleting the drive is permanent: you lose access immediately. CoCalc removes its key from the live database and cleans up the stored data afterward. Storage is billed through the day you request deletion (${CLOUD_HOME_STORAGE_PRICE_TEXT}). Cleanup adds no charge.`;

export const CLOUD_HOME_KEEP_TEXT = `Keep /home in cloud storage under Kept /home data. It is never deleted automatically: it stays until it is deleted there, billed to the VM's owner as storage (${CLOUD_HOME_STORAGE_PRICE_TEXT}). A kept drive can't be attached to a new VM or downloaded yet: to keep using /home on another machine, stop this VM instead of deleting it (a stopped VM can start again on any machine, provider or region). Copy what you need before deleting.`;

/** "/home stores about 2.5 GB now (about $0.13/month)." */
export function cloudHomeSizeText(bytes: number | null | undefined): string {
  if (bytes == null) return "";
  return `/home stores about ${formatStoredBytes(bytes)} now (about ${formatStorageMonthly(bytes)}).`;
}

export const CLOUD_HOME_KEEP_RUNNING_TEXT =
  "The VM is running: /home is saved first, then the server is deleted. If that save fails, nothing is deleted.";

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
    | "name"
    | "state"
    | "desired_state"
    | "home_volume_id"
    | "metadata"
    | "cloud_home_status"
  >;
  onCancel: () => void;
  onDelete: (cloudHome?: CloudHomeOnDelete) => void | Promise<void>;
}) {
  const [choice, setChoice] = useState<CloudHomeOnDelete>("delete");
  const [busy, setBusy] = useState(false);
  const labelId = useId();
  const cloudHome = !!vm && vmHasCloudHome(vm);
  const running = vm?.state === "ready" || vm?.state === "starting";
  const size = cloudHomeSizeText(vm?.cloud_home_status?.stored_bytes);

  // every dialog starts with the default: delete
  useEffect(() => {
    setChoice("delete");
  }, [vm?.name]);

  return (
    <Modal
      open={!!vm}
      title={vm ? `Delete ${vm.name}?` : undefined}
      okText="Delete VM"
      okButtonProps={{ danger: true }}
      confirmLoading={busy}
      onCancel={onCancel}
      onOk={async () => {
        setBusy(true);
        try {
          await onDelete(cloudHome ? choice : undefined);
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
          <Paragraph strong id={labelId} style={{ marginBottom: 8 }}>
            The VM's /home in cloud storage
          </Paragraph>
          <Radio.Group
            aria-labelledby={labelId}
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
          >
            <Space orientation="vertical">
              <Radio value="delete">
                <Text strong>Delete /home</Text>. {CLOUD_HOME_DELETE_TEXT}
              </Radio>
              <Radio value="keep">
                <Text strong>Keep /home</Text>. {CLOUD_HOME_KEEP_TEXT}
                {size ? ` ${size}` : ""}
                {running ? ` ${CLOUD_HOME_KEEP_RUNNING_TEXT}` : ""}
              </Radio>
            </Space>
          </Radio.Group>
          <Paragraph type="secondary" style={{ marginTop: 12 }}>
            <CloudDriveBackupNote projectId={projectId} />
          </Paragraph>
        </>
      )}
    </Modal>
  );
}
