/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockOpenProjectDocs = jest.fn();
const mockOpenAppDocs = jest.fn();
jest.mock("@cocalc/frontend/docs/navigation", () => ({
  openProjectDocs: (opts: any) => mockOpenProjectDocs(opts),
  openAppDocs: (slug: string) => mockOpenAppDocs(slug),
}));

import ComputeVmDeleteDialog from "./compute-vm-delete-dialog";
import {
  CLOUD_DRIVE_DOCS_SLUG,
  CLOUD_DRIVE_NOT_BACKED_UP_TEXT,
  CloudDriveBackupNote,
} from "./compute-vm-cloud-drive";

beforeEach(() => jest.clearAllMocks());

describe("the cloud drive is not a backup", () => {
  it("says so in William's words, with a Details link to the docs page", async () => {
    expect(CLOUD_DRIVE_NOT_BACKED_UP_TEXT).toBe(
      "Cloud drive is not backed up. It is saved about every 15 minutes and when the VM stops; if the VM is lost, changes since the last save can be lost. To back up data stored here, copy it periodically (via rsync) to your project's home directory or use your own backup solution (e.g., Backblaze).",
    );
    render(<CloudDriveBackupNote projectId="p1" />);
    expect(
      screen.getByText(/Cloud drive is not backed up/),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", {
        name: "Details: how the cloud drive works",
      }),
    );
    expect(mockOpenProjectDocs).toHaveBeenCalledWith({
      projectId: "p1",
      slug: CLOUD_DRIVE_DOCS_SLUG,
    });
  });

  it("without a project, the app's docs open", async () => {
    render(<CloudDriveBackupNote />);
    await userEvent.click(screen.getByRole("button", { name: /Details/ }));
    expect(mockOpenAppDocs).toHaveBeenCalledWith("projects/cloud-drive");
  });

  it("the delete dialog of a cloud /home VM says it, and never promises a 7-day wait", async () => {
    render(
      <ComputeVmDeleteDialog
        vm={
          {
            name: "gpu-box",
            state: "stopped",
            desired_state: "stopped",
            home_volume_id: null,
            metadata: { cloud_home: true },
          } as any
        }
        projectId="p1"
        onCancel={() => {}}
        onDelete={() => {}}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Cloud drive is not backed up.");
    expect(dialog).not.toHaveTextContent(/7 days|storage lock/);
    // (review M1 / vanta MUST-1: what the user can rely on, nothing more)
    expect(dialog).toHaveTextContent(
      "Deleting the drive is permanent: you lose access immediately.",
    );
    expect(dialog).not.toHaveTextContent(
      /can't be read or recovered|also not by CoCalc/,
    );
    // (William, Dec 18 2026: a kept drive is meant to attach to a new VM;
    //  the text must not say it can't)
    expect(dialog).not.toHaveTextContent(/can't be attached/);
    expect(dialog).toHaveTextContent("Copy what you need before deleting.");
    await userEvent.click(screen.getByRole("button", { name: /Details/ }));
    expect(mockOpenProjectDocs).toHaveBeenCalledWith({
      projectId: "p1",
      slug: "projects/cloud-drive",
    });
  });
});
