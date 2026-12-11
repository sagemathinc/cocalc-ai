/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IpynbSaveConflict } from "../ipynb-save-conflict";

function setup(dismissed = false) {
  const actions: any = {
    resolveIpynbSaveConflict: jest.fn(async () => {}),
    reopenIpynbSaveConflict: jest.fn(),
  };
  render(<IpynbSaveConflict actions={actions} conflict={{ dismissed }} />);
  return actions;
}

describe("IpynbSaveConflict", () => {
  it("is a named dialog offering the four choices by name", async () => {
    const actions = setup();
    await screen.findByRole("dialog", {
      name: "This notebook changed on disk",
    });
    for (const [name, choice] of [
      ["Overwrite", "overwrite"],
      ["Reload", "reload"],
      ["Save as copy", "copy"],
      ["Cancel", "cancel"],
    ]) {
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() =>
        expect(actions.resolveIpynbSaveConflict).toHaveBeenLastCalledWith(
          choice,
        ),
      );
    }
  });

  it("Escape cancels (keeps editing, saves nothing)", async () => {
    const actions = setup();
    const dialog = await screen.findByRole("dialog", {
      name: "This notebook changed on disk",
    });
    fireEvent.keyDown(dialog, { key: "Escape", keyCode: 27 });
    await waitFor(() =>
      expect(actions.resolveIpynbSaveConflict).toHaveBeenCalledWith("cancel"),
    );
  });

  it("once dismissed, shows that the notebook isn't saved, with a way back", () => {
    const actions = setup(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByText("Not saved: this notebook's file changed on disk."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resolve…" }));
    expect(actions.reopenIpynbSaveConflict).toHaveBeenCalled();
  });

  it("shows an error from a choice that failed, as an alert", async () => {
    const actions = setup();
    actions.resolveIpynbSaveConflict.mockRejectedValueOnce(
      new Error("no free name for a copy"),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Save as copy" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "no free name for a copy",
    );
  });
});
