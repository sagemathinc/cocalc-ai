/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// During a rollout the server can offer a provider before this page has its
// adapter. The dialogs must keep working for the providers it knows.

import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import { catalog as knownCatalog } from "@cocalc/frontend/course/test/course-vm-template-fixture";
import { VmCreateModal, VolumeCreateModal } from "../compute-vms";
import { defaultComputeVmProvider, withKnownComputeVmProviders } from ".";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        compute: { getCatalog: async () => ({}) },
        computeFunding: {
          listSources: async () => ({ as_of: "", sources: [] }),
        },
      },
    },
  },
}));
jest.mock("../../hosts/hooks/use-host-pricing-settings", () => ({
  useHostPricingSettings: () => ({}),
}));

const FAKE = "newcloud" as any;

// a newer server's catalog: a provider this page doesn't know, as default
const serverCatalog: ComputeCatalog = {
  ...knownCatalog,
  providers: [FAKE, ...knownCatalog.providers],
  operating_systems: knownCatalog.operating_systems.map((os) => ({
    ...os,
    providers: [FAKE, ...os.providers],
  })),
  defaults: {
    ...knownCatalog.defaults,
    provider: FAKE,
    region: "newcloud-east",
    zone: "",
    machine_type: "big-gpu",
  },
};

const knownProvider = knownCatalog.providers[0];

function createProps(catalog: ComputeCatalog, provider: any) {
  return {
    open: true,
    catalog,
    volumes: [],
    initial: {
      ...catalog.defaults,
      provider,
      name: "Test VM",
      funding_mode: "account-prepaid" as const,
      pricing_model: "on_demand" as const,
      allow_on_demand_fallback: false,
    },
    projectSshPublicKey: null,
    sshKeys: [],
    saving: false,
    preferredR2Region: undefined,
    onCancel: jest.fn(),
    onCreate: jest.fn(),
  };
}

describe("a provider this page doesn't know", () => {
  it("is left out of the catalog, and the default falls back to a known one", () => {
    const catalog = withKnownComputeVmProviders(serverCatalog);
    expect(catalog.providers).toEqual(knownCatalog.providers);
    expect(catalog.operating_systems[0].providers).not.toContain(FAKE);
    expect(catalog.defaults.provider).toBe(knownProvider);
    // the unknown provider's location and machine are not reused
    expect(catalog.defaults.region).toBe("");
    expect(catalog.defaults.machine_type).toBe("");
    expect(defaultComputeVmProvider(serverCatalog)).toBe(knownProvider);
  });

  it("(control) a catalog of known providers passes through unchanged", () => {
    expect(withKnownComputeVmProviders(knownCatalog)).toBe(knownCatalog);
  });

  it("does not break the create dialog, and blocks creating that provider", () => {
    render(<VmCreateModal {...createProps(serverCatalog, FAKE)} />);
    expect(
      screen.getByText("This page can't configure newcloud VMs"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create server", exact: true }),
    ).toBeDisabled();
  });

  it("does not break the create dialog with the normalized catalog", () => {
    const catalog = withKnownComputeVmProviders(serverCatalog);
    render(<VmCreateModal {...createProps(catalog, knownProvider)} />);
    expect(
      screen.getByRole("dialog", { name: "Create Test VM" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/can't configure/)).toBeNull();
  });

  it("does not break the volume dialog", () => {
    render(
      <VolumeCreateModal
        open
        catalog={serverCatalog}
        saving={false}
        onCancel={jest.fn()}
        onCreate={jest.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Create volume" }),
    ).toBeInTheDocument();
  });
});
