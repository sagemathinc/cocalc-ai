/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectComputeVms, volumeAttachmentLabel } from "./compute-vms";
import { VM_PREVIEW_CATALOG } from "./compute-vms-preview";

const rate = (usd: string) => ({
  hourly_cost_usd: usd,
  pricing_snapshot: { version: 1, components: [], hourly_cost_usd: usd },
});
function vm(provider: string, name: string) {
  return {
    id: `${name}-id`,
    name,
    provider,
    region: "CANADA-1",
    machine_type: "n1-cpu-medium",
    state: "running",
    desired_state: "running",
    effective_pricing_model: "on_demand",
    desired_pricing_model: "on_demand",
    operating_system: "linux",
    egress_summary: {},
    public_ports: [22, 443],
    metadata: {
      billing: {
        running_rates: { on_demand: rate("0.66"), spot: rate("0.66") },
        stopped_rate: rate("0"),
      },
    },
  };
}
let mockVms: any[] = [];
beforeEach(() => {
  mockVms = [vm("hyperstack", "hs-vm"), vm("gcp", "gcp-vm")];
});
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        compute: {
          getCatalog: async () => VM_PREVIEW_CATALOG,
          listVms: async () => mockVms,
          listProjectVms: async () => mockVms,
          listVolumes: async () => [],
          listVmProjectAccess: async () => [],
        },
      },
    },
  },
}));
jest.mock("@cocalc/frontend/app-framework", () => ({
  ...jest.requireActual("@cocalc/frontend/app-framework"),
  useRedux: () => undefined,
  useTypedRedux: () => undefined,
}));
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  useFreshAuthAction: () => ({ freshAuthModalProps: {} }),
  FreshAuthModal: () => null,
}));
jest.mock("../hosts/hooks/use-host-pricing-settings", () => ({
  useHostPricingSettings: () => ({}),
}));

it("shows a Spot price only for providers that offer Spot", async () => {
  render(<ProjectComputeVms />);
  const row = async (name: string) =>
    (await screen.findByText(name)).closest("tr") as HTMLElement;
  const costDetails = async (name: string) => {
    fireEvent.click(
      within(await row(name)).getByRole("button", { name: /while running/ }),
    );
    return (await screen.findByText(`Cost and usage for ${name}`)).closest(
      ".ant-popover",
    ) as HTMLElement;
  };
  // the row shows the current rate only
  expect(within(await row("gcp-vm")).queryByText(/Spot/)).toBeNull();
  expect(
    within(await costDetails("gcp-vm")).getByText(/Spot running cost/),
  ).toBeInTheDocument();
  expect(
    within(await costDetails("hs-vm")).queryByText(/Spot/),
  ).not.toBeInTheDocument();
});

const row = async (name: string) =>
  (await screen.findByText(name)).closest("tr") as HTMLElement;

it("shows a Course funding column only when some VM has course funding", async () => {
  const { unmount } = render(<ProjectComputeVms />);
  await row("hs-vm");
  expect(
    screen.queryByRole("columnheader", { name: "Course funding" }),
  ).toBeNull();
  unmount();
  mockVms[1] = {
    ...mockVms[1],
    funding_status: {
      state: "running",
      source: { kind: "personal" },
      as_of: new Date().toISOString(),
    },
  };
  render(<ProjectComputeVms />);
  await row("hs-vm");
  expect(
    screen.getByRole("columnheader", { name: "Course funding" }),
  ).toBeInTheDocument();
});

it("says what a stop kept, without a stale-status warning, for a stopped VM", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "stopped",
    desired_state: "stopped",
    provider_state: "missing",
    provider_observed_at: new Date(Date.now() - 3600_000).toISOString(),
  };
  render(<ProjectComputeVms />);
  const stopped = await row("hs-vm");
  expect(within(stopped).getByText("Stopped")).toBeInTheDocument();
  expect(
    within(stopped).getByText("Server deleted; /home kept"),
  ).toBeInTheDocument();
  expect(within(stopped).queryByText(/Last checked/)).toBeNull();
  // (control) GCP keeps its server when stopped
  expect(
    within(await row("gcp-vm")).queryByText("Server deleted; /home kept"),
  ).toBeNull();
});

it("shows why a VM is not running, also when the start left it stopped", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "failed",
    error: "Error: SSH readiness timed out: Error: Command failed: ssh ...",
  };
  mockVms[1] = {
    ...mockVms[1],
    state: "stopped",
    desired_state: "stopped",
    error: "No capacity for n2-standard-4 in us-west1. Start it again later.",
  };
  render(<ProjectComputeVms />);
  expect(
    within(await row("hs-vm")).getByText("Did not finish starting"),
  ).toBeInTheDocument();
  expect(within(await row("hs-vm")).getByText("Failed")).toBeInTheDocument();
  expect(
    within(await row("gcp-vm")).getByText("No capacity for this machine"),
  ).toBeInTheDocument();
});

it("opens a VM's actions from the keyboard", async () => {
  const user = userEvent.setup();
  render(<ProjectComputeVms />);
  const more = within(await row("hs-vm")).getByRole("button", {
    name: "Manage hs-vm",
  });
  more.focus();
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("menuitem", { name: /Project access \(0\)/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("menuitem", { name: /Delete VM/ }),
  ).toBeInTheDocument();
  // the server cell names the project access and opens it too
  expect(
    within(await row("hs-vm")).getByRole("button", {
      name: "No project SSH access",
    }),
  ).toBeInTheDocument();
});

it("names a volume's attachment in words", () => {
  expect(volumeAttachmentLabel("attached", "hs2")).toBe("Attached to hs2");
  expect(volumeAttachmentLabel("reserved", "hs2")).toBe(
    "Kept for hs2 (stopped)",
  );
  expect(volumeAttachmentLabel("detached")).toBe("Not attached");
  expect(volumeAttachmentLabel("attaching", "hs2")).toBe("attaching · hs2");
});

it("shows a VM being started as Starting, without a stale-status warning", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "starting",
    desired_state: "running",
    provider_state: "stopped",
    provider_observed_at: new Date(Date.now() - 13 * 3600_000).toISOString(),
  };
  render(<ProjectComputeVms />);
  const starting = await row("hs-vm");
  expect(within(starting).getByText("Starting")).toBeInTheDocument();
  expect(within(starting).queryByText("Stopped")).toBeNull();
  expect(within(starting).queryByText(/Last checked/)).toBeNull();
});

it("offers a way out when a start found no capacity", async () => {
  mockVms[0] = {
    ...mockVms[0],
    state: "stopped",
    desired_state: "stopped",
    error:
      "no capacity for n3-RTX-A6000x1 in CANADA-1 right now. Start it again later, or choose another machine type in CANADA-1.",
  };
  render(<ProjectComputeVms />);
  fireEvent.click(
    within(await row("hs-vm")).getByText("No capacity for this machine"),
  );
  // this test's catalog has no machines, so nothing else is in stock
  expect(
    await screen.findByText(
      "No other machine in CANADA-1 is in stock right now. Try again later.",
    ),
  ).toBeInTheDocument();
});
