/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CliInstallHint, providerErrorSummary } from "./compute-vms";

describe("the CLI hint", () => {
  it("is a small button that reveals the install command, by mouse or keyboard", async () => {
    const user = userEvent.setup();
    render(<CliInstallHint />);
    const button = screen.getByRole("button", { name: "Use the CLI" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/Install the CoCalc CLI/)).toBeNull();
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("link", { name: "Install the CoCalc CLI" }),
    ).toBeVisible();
    // keyboard: Enter on the focused button hides it again
    button.focus();
    await user.keyboard("{Enter}");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/Install the CoCalc CLI/)).toBeNull();
  });
});

describe("provider error summaries", () => {
  it("say in plain words that a machine isn't offered in the region", () => {
    expect(
      providerErrorSummary(
        "could not start after 3 attempts: Error: RunPod machine 'rtx-2000-ada-generation-x1' is not offered in EU-RO-1",
      ),
    ).toBe("This machine isn't offered in this region now");
    // (control) unknown errors keep the generic summary
    expect(providerErrorSummary("something else")).toBe(
      "Provider operation failed",
    );
  });
});
