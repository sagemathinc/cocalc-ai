/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ComputeVmDeleteDialog, {
  CLOUD_HOME_DELETE_TEXT,
  CLOUD_HOME_STOP_INSTEAD_TEXT,
  HOME_VOLUME_RETAINED_TEXT,
} from "./compute-vm-delete-dialog";

function vm(overrides: any = {}) {
  return {
    name: "gpu-box",
    state: "stopped",
    desired_state: "stopped",
    home_volume_id: null,
    metadata: { temporary_home: true, cloud_home: true },
    ...overrides,
  } as any;
}

describe("deleting a VM", () => {
  it("a cloud-drive VM: deleting it deletes the drive, said plainly; there is no Keep option", async () => {
    const user = userEvent.setup();
    const onDelete = jest.fn();
    render(
      <ComputeVmDeleteDialog
        vm={vm({ state: "ready", desired_state: "running" })}
        onCancel={() => {}}
        onDelete={onDelete}
      />,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete gpu-box?",
    });
    expect(dialog).toHaveTextContent(CLOUD_HOME_DELETE_TEXT);
    expect(dialog).toHaveTextContent(
      "Deleting this VM also deletes its cloud drive (/home).",
    );
    expect(dialog).toHaveTextContent(
      "Deleting the drive is permanent and can't be undone",
    );
    expect(dialog).toHaveTextContent(CLOUD_HOME_STOP_INSTEAD_TEXT);
    // (William, Dec 18 2026: no Keep for cloud drives)
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(dialog).not.toHaveTextContent(/Keep \/home|Kept \/home/);
    expect(dialog).not.toHaveTextContent(HOME_VOLUME_RETAINED_TEXT);
    await user.click(
      screen.getByRole("button", { name: "Delete VM and drive" }),
    );
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("delete"));
  });

  it("deleting the drive gives the storage price, with no minimum charge", async () => {
    render(
      <ComputeVmDeleteDialog
        vm={vm()}
        onCancel={() => {}}
        onDelete={() => {}}
      />,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete gpu-box?",
    });
    expect(dialog).toHaveTextContent("$0.05 per GB per month");
    expect(dialog).toHaveTextContent(
      "Storage is billed through the day you request deletion",
    );
    expect(dialog).not.toHaveTextContent(/minimum|7 days|storage lock/);
  });

  it("a VM with a provider home volume says the volume is retained", async () => {
    render(
      <ComputeVmDeleteDialog
        vm={vm({ home_volume_id: "vol-1", metadata: {} })}
        onCancel={() => {}}
        onDelete={jest.fn()}
      />,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete gpu-box?",
    });
    expect(dialog).toHaveTextContent(HOME_VOLUME_RETAINED_TEXT);
    expect(dialog).not.toHaveTextContent(CLOUD_HOME_DELETE_TEXT);
  });

  it("a VM without cloud /home has no choice to make", async () => {
    const onDelete = jest.fn();
    const user = userEvent.setup();
    render(
      <ComputeVmDeleteDialog
        vm={vm({ metadata: {} })}
        onCancel={() => {}}
        onDelete={onDelete}
      />,
    );
    await screen.findByRole("dialog", { name: "Delete gpu-box?" });
    expect(screen.queryByRole("radiogroup")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete VM" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(undefined));
  });

  it("Escape cancels without deleting", async () => {
    const user = userEvent.setup();
    const onDelete = jest.fn();
    const onCancel = jest.fn();
    render(
      <ComputeVmDeleteDialog
        vm={vm()}
        onCancel={onCancel}
        onDelete={onDelete}
      />,
    );
    await screen.findByRole("dialog", { name: "Delete gpu-box?" });
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
  });
});
