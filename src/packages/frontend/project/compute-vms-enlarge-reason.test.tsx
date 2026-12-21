/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A disabled Enlarge button's reason is reachable from the keyboard: its
// wrapper takes focus and shows the reason then, as on hover.

import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VolumeEnlargeButton } from "./compute-vms";
import { volumeResizeNote } from "./compute-vm-providers";

const volume = {
  id: "vol-1",
  name: "gpu-home",
  provider: "hyperstack",
  state: "ready",
} as any;

it("tab reaches the reason of a disabled Enlarge", async () => {
  const reason = volumeResizeNote("hyperstack");
  expect(reason).toBeTruthy();
  const user = userEvent.setup();
  render(<VolumeEnlargeButton volume={volume} onClick={jest.fn()} />);
  const button = screen.getByRole("button", { name: /Enlarge gpu-home/ });
  expect(button).toBeDisabled();
  await user.tab();
  const wrapper = screen.getByTestId("enlarge-reason-vol-1");
  expect(wrapper).toHaveFocus();
  // (described by the reason, for screen readers)
  expect(wrapper).toHaveAccessibleDescription(reason!);
  await waitFor(() =>
    expect(screen.getByRole("tooltip")).toHaveTextContent(reason!),
  );
});
