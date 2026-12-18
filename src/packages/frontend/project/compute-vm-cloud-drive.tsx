/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What a VM's cloud drive (cloud /home) is not: a backup (William, Dec 18
// 2026: "cloud drive" is a drive, modeled on persistent disks, not a backup).
// The text is William's approved wording, shown wherever the cloud drive is
// chosen or kept, with a link to the docs page that explains how it works.

import { Button } from "antd";
import { openAppDocs, openProjectDocs } from "@cocalc/frontend/docs/navigation";

export const CLOUD_DRIVE_NOT_BACKED_UP_TEXT =
  "Cloud drive is not backed up. It is saved about every 15 minutes and when the VM stops; if the VM is lost, changes since the last save can be lost. To back up data stored here, copy it periodically (via rsync) to your project's home directory or use your own backup solution (e.g., Backblaze).";

/** The docs page on how the cloud drive works (src/packages/docs). */
export const CLOUD_DRIVE_DOCS_SLUG = "projects/cloud-drive";

export function openCloudDriveDocs(projectId?: string): void {
  if (projectId) {
    openProjectDocs({ projectId, slug: CLOUD_DRIVE_DOCS_SLUG });
  } else {
    openAppDocs(CLOUD_DRIVE_DOCS_SLUG);
  }
}

/** The "not backed up" text with a Details link to the docs page. */
export function CloudDriveBackupNote({ projectId }: { projectId?: string }) {
  return (
    <>
      {CLOUD_DRIVE_NOT_BACKED_UP_TEXT}{" "}
      <Button
        type="link"
        size="small"
        style={{ padding: 0, height: "auto" }}
        aria-label="Details: how the cloud drive works"
        onClick={() => openCloudDriveDocs(projectId)}
      >
        Details
      </Button>
    </>
  );
}
