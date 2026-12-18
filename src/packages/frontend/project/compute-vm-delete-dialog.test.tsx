/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ComputeVmDeleteDialog, {
  CLOUD_HOME_DELETE_TEXT,
  CLOUD_HOME_KEEP_RUNNING_TEXT,
  CLOUD_HOME_KEEP_TEXT,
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

const choices = () =>
  screen.getByRole("radiogroup", {
    name: "The VM's /home in cloud storage",
  });

describe("deleting a VM", () => {
  it("a cloud /home VM: deleting /home is the default, and says what it means", async () => {
    const user = userEvent.setup();
    const onDelete = jest.fn();
    render(
      <ComputeVmDeleteDialog
        vm={vm()}
        onCancel={() => {}}
        onDelete={onDelete}
      />,
    );
    expect(
      await screen.findByRole("dialog", { name: "Delete gpu-box?" }),
    ).toBeInTheDocument();
    expect(choices()).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Delete \/home/ })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /Keep \/home/ }),
    ).not.toBeChecked();
    expect(
      screen.getByText(CLOUD_HOME_DELETE_TEXT, { exact: false }),
    ).toBeInTheDocument();
    // the destructive choice is the default, but not called "recommended"
    const dialog = screen.getByRole("dialog", { name: "Delete gpu-box?" });
    expect(dialog).not.toHaveTextContent(/recommended/i);
    expect(dialog).not.toHaveTextContent(/unreadable/i);
    // no provider home volume to retain: no claim that one is
    expect(dialog).not.toHaveTextContent(HOME_VOLUME_RETAINED_TEXT);
    expect(dialog).not.toHaveTextContent(CLOUD_HOME_KEEP_RUNNING_TEXT);
    await user.click(screen.getByRole("button", { name: "Delete VM" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("delete"));
  });

  it("both choices give the storage price, with no minimum charge; Keep gives /home's size when known", async () => {
    const { unmount } = render(
      <ComputeVmDeleteDialog
        vm={vm({ cloud_home_status: { stored_bytes: 2_500_000_000 } })}
        onCancel={() => {}}
        onDelete={() => {}}
      />,
    );
    const keep = await screen.findByRole("radio", { name: /Keep \/home/ });
    const remove = screen.getByRole("radio", { name: /Delete \/home/ });
    for (const choice of [keep, remove]) {
      const label = choice.closest("label")!;
      expect(label).toHaveTextContent("$0.05 per GB per month");
      // no minimum charge (William, Dec 18 2026), no 7-day storage lock
      expect(label).not.toHaveTextContent(/minimum|7 days|storage lock/);
    }
    expect(keep.closest("label")).toHaveTextContent(
      "/home stores about 2.5 GB now (about $0.13/month).",
    );
    expect(keep.closest("label")).toHaveTextContent(CLOUD_HOME_KEEP_TEXT);
    unmount();
    // size unknown: no size
    render(
      <ComputeVmDeleteDialog
        vm={vm()}
        onCancel={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(
      (await screen.findByRole("radio", { name: /Keep \/home/ })).closest(
        "label",
      ),
    ).not.toHaveTextContent("/home stores about");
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

  it("keeping /home is chosen from the keyboard", async () => {
    const user = userEvent.setup();
    const onDelete = jest.fn();
    render(
      <ComputeVmDeleteDialog
        vm={vm({ state: "ready", desired_state: "running" })}
        onCancel={() => {}}
        onDelete={onDelete}
      />,
    );
    const del = await screen.findByRole("radio", { name: /Delete \/home/ });
    del.focus();
    await user.keyboard("{ArrowDown}");
    const keep = screen.getByRole("radio", { name: /Keep \/home/ });
    expect(keep).toBeChecked();
    expect(keep).toHaveFocus();
    // a running VM: /home is saved first, then the server is deleted
    expect(
      screen.getByRole("dialog", { name: "Delete gpu-box?" }),
    ).toHaveTextContent(CLOUD_HOME_KEEP_RUNNING_TEXT);
    expect(screen.queryByText(/stop it/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete VM" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("keep"));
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
