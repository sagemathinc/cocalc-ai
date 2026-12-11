/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IpynbSaveConflict } from "../ipynb-save-conflict";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function makeActions() {
  return {
    resolveIpynbSaveConflict: jest.fn(async (_choice: string) => {}),
    reopenIpynbSaveConflict: jest.fn(),
  } as any;
}

const dialogName = "This notebook changed on disk";

describe("IpynbSaveConflict", () => {
  it("is a named dialog offering the four choices by name", async () => {
    const actions = makeActions();
    render(<IpynbSaveConflict actions={actions} conflict={{}} />);
    await screen.findByRole("dialog", { name: dialogName });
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

  it("takes focus when it opens and gives it back when the conflict is gone", async () => {
    const actions = makeActions();
    const { rerender } = render(
      <>
        <button>Notebook</button>
        <IpynbSaveConflict actions={actions} />
      </>,
    );
    const trigger = screen.getByRole("button", { name: "Notebook" });
    trigger.focus();
    rerender(
      <>
        <button>Notebook</button>
        <IpynbSaveConflict actions={actions} conflict={{}} />
      </>,
    );
    const dialog = await screen.findByRole("dialog", { name: dialogName });
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    rerender(
      <>
        <button>Notebook</button>
        <IpynbSaveConflict actions={actions} />
      </>,
    );
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("Escape cancels (keeps editing, saves nothing)", async () => {
    const actions = makeActions();
    render(<IpynbSaveConflict actions={actions} conflict={{}} />);
    const dialog = await screen.findByRole("dialog", { name: dialogName });
    fireEvent.keyDown(dialog, { key: "Escape", keyCode: 27 });
    await waitFor(() =>
      expect(actions.resolveIpynbSaveConflict).toHaveBeenCalledWith("cancel"),
    );
  });

  it("while a choice runs, Escape, close and other buttons start nothing else", async () => {
    const actions = makeActions();
    const reload = deferred();
    actions.resolveIpynbSaveConflict.mockImplementationOnce(
      async () => await reload.promise,
    );
    render(<IpynbSaveConflict actions={actions} conflict={{}} />);
    const dialog = await screen.findByRole("dialog", { name: dialogName });
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    fireEvent.keyDown(dialog, { key: "Escape", keyCode: 27 });
    fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    expect(actions.resolveIpynbSaveConflict).toHaveBeenCalledTimes(1);
    expect(actions.resolveIpynbSaveConflict).toHaveBeenCalledWith("reload");
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    reload.resolve();
    // done: choices are possible again
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("once dismissed, shows that the notebook isn't saved, with a way back", () => {
    const actions = makeActions();
    render(
      <IpynbSaveConflict actions={actions} conflict={{ dismissed: true }} />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByText("Not saved: this notebook's file changed on disk."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resolve…" }));
    expect(actions.reopenIpynbSaveConflict).toHaveBeenCalled();
  });

  it("shows an error from a choice that failed, as an alert", async () => {
    const actions = makeActions();
    actions.resolveIpynbSaveConflict.mockRejectedValueOnce(
      new Error("no free name for a copy"),
    );
    render(<IpynbSaveConflict actions={actions} conflict={{}} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Save as copy" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "no free name for a copy",
    );
  });
});
