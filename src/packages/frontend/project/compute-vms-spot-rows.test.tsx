/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import { ProjectComputeVms } from "./compute-vms";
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
const mockVms = [vm("hyperstack", "hs-vm"), vm("gcp", "gcp-vm")];
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        compute: {
          getCatalog: async () => VM_PREVIEW_CATALOG,
          listVms: async () => mockVms,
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
  const hyperstack = await row("hs-vm");
  const gcp = await row("gcp-vm");
  expect(within(gcp).getByText("Standard")).toBeVisible();
  expect(within(gcp).getByText("Spot")).toBeVisible();
  expect(within(hyperstack).getByText("Standard")).toBeVisible();
  expect(within(hyperstack).queryByText("Spot")).not.toBeInTheDocument();
});
