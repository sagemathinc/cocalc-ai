/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import VolumeDeleteConfirm from "./compute-volume-delete-confirm";

it("deletes a home volume only after its name is typed", async () => {
  const user = userEvent.setup();
  const onDelete = jest.fn();
  render(<VolumeDeleteConfirm name="vm-home-4" onDelete={onDelete} />);
  await user.click(screen.getByRole("button", { name: "Delete" }));
  const field = await screen.findByLabelText("Type vm-home-4 to confirm");
  const confirm = screen.getByRole("button", { name: "Delete volume" });
  expect(confirm).toBeDisabled();
  // a wrong or partial name doesn't enable it
  await user.type(field, "vm-home");
  expect(confirm).toBeDisabled();
  await user.type(field, "-4");
  expect(confirm).toBeEnabled();
  // keyboard: Tab from the field reaches Cancel, then Delete volume
  await user.tab();
  await user.tab();
  expect(confirm).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onDelete).toHaveBeenCalledTimes(1);
});

it("starts empty every time it opens, and can't open for an attached volume", async () => {
  const user = userEvent.setup();
  const onDelete = jest.fn();
  const { rerender } = render(
    <VolumeDeleteConfirm name="vm-home-4" onDelete={onDelete} />,
  );
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await user.type(
    await screen.findByLabelText("Type vm-home-4 to confirm"),
    "vm-home-4",
  );
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(screen.getByLabelText("Type vm-home-4 to confirm")).toHaveValue("");
  expect(screen.getByRole("button", { name: "Delete volume" })).toBeDisabled();
  expect(onDelete).not.toHaveBeenCalled();
  rerender(
    <VolumeDeleteConfirm name="vm-home-4" disabled onDelete={onDelete} />,
  );
  expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
});
