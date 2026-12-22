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
    // (control) only an empty error keeps the generic summary
    expect(providerErrorSummary("")).toBe("Provider operation failed");
  });

  it("say where there is no capacity, for which machine", () => {
    expect(
      providerErrorSummary(
        "no capacity in Hyperstack NORWAY-1 for n3-RTX-A4000x1 right now (the new server went into ERROR). Start it again later. In stock now: Hyperstack CANADA-1 n3-L40x1 (1× L40, 48 GB).",
      ),
    ).toBe("No capacity in Hyperstack NORWAY-1 for n3-RTX-A4000x1");
    // older errors, without the provider
    expect(
      providerErrorSummary("no capacity in CANADA-1 for n3-A100x1 right now."),
    ).toBe("No capacity in CANADA-1 for n3-A100x1");
  });

  it("show any other reason itself, not 'Provider operation failed'", () => {
    expect(
      providerErrorSummary(
        "could not start after 3 attempts: Error: Nebius operation computeoperation-e00 failed: INTERNAL",
      ),
    ).toBe(
      "Could not start: Nebius operation computeoperation-e00 failed: INTERNAL",
    );
    expect(providerErrorSummary("Error: Hyperstack VM 7 is in ERROR")).toBe(
      "Hyperstack VM 7 is in ERROR",
    );
    const long = providerErrorSummary(`Error: ${"word ".repeat(60)}`);
    expect(long.length).toBeLessThanOrEqual(111);
    expect(long.endsWith("…")).toBe(true);
  });
});
