/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  ComputeApi,
  ComputeCatalog,
  ComputeVm,
} from "@cocalc/conat/hub/api/compute";
import { catalog as withoutOffer } from "@cocalc/frontend/course/test/course-vm-template-fixture";
import {
  cloudDriveOffer,
  DeleteWithCloudDrive,
  withCloudDrive,
} from "./compute-vm-cloud-drive";
import { createVmWithHomeVolume } from "./compute-vm-create-workflow";
import { VmCreateModal } from "./compute-vms";
import { vmCreateCli } from "./compute-vms-cli";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        computeFunding: {
          listSources: async () => ({
            as_of: new Date().toISOString(),
            sources: [],
          }),
        },
      },
    },
  },
}));
jest.mock("../hosts/hooks/use-host-pricing-settings", () => ({
  useHostPricingSettings: () => ({}),
}));

// (which provider it is makes no difference to the dialog)
const catalog: ComputeCatalog = {
  ...withoutOffer,
  cloud_home: {
    providers: ["gcp"],
    usd_per_gb_month: "0.05",
    max_gb: 200,
    max_volumes: 10,
  },
};
const course = {
  kind: "course" as const,
  payer_account_id: "11111111-1111-4111-8111-111111111111",
  pool_id: "22222222-2222-4222-8222-222222222222",
  grant_id: "33333333-3333-4333-8333-333333333333",
};

const onCreate = jest.fn();
beforeEach(() => jest.clearAllMocks());

function dialog(from: ComputeCatalog = catalog, initial: object = {}) {
  render(
    <VmCreateModal
      open
      catalog={from}
      volumes={[]}
      initial={{
        ...catalog.defaults,
        machine_type: "e2-standard-4",
        name: "box",
        funding_mode: "account-prepaid",
        // (as when a Spot VM with a deadline is copied)
        pricing_model: "spot",
        allow_on_demand_fallback: true,
        ttl_minutes: 60,
        stop_after_minutes: 90,
        use_project_ssh_key: false,
        configure_project_ssh: false,
        create_home_volume: false,
        new_home_volume_name: "vm-home",
        new_home_volume_size_gb: 50,
        ...initial,
      }}
      projectSshPublicKey={null}
      sshKeys={[]}
      saving={false}
      preferredR2Region={undefined}
      onCancel={jest.fn()}
      onCreate={onCreate}
    />,
  );
}
const choice = (name: RegExp) => screen.queryByRole("radio", { name });
const CLOUD = /cloud drive \(recommended\)/;

async function create() {
  const user = userEvent.setup();
  const button = () =>
    screen.getAllByRole("button", { name: "Create VM", exact: true });
  await user.click(button()[0]);
  await waitFor(() => expect(button()).toHaveLength(2));
  const terms = document.querySelector(".ant-popconfirm")!.textContent;
  await user.click(button()[1]);
  await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  return { terms, values: onCreate.mock.calls[0][0] };
}

it("is the choice where it is offered, with its price and what a stop deletes", async () => {
  dialog();
  await waitFor(() => expect(choice(CLOUD)).toBeChecked());
  expect(choice(CLOUD)!.closest("label")).toHaveTextContent(
    "$0.05/GB per month",
  );
  const terms = screen
    .getByText(/survives when this VM stops/)
    .closest<HTMLElement>(".ant-alert")!;
  for (const text of [
    /Everything else on the VM is deleted at each stop/,
    /takes longer to start.*up to 200 GB/,
    /goes on while the VM is stopped, until you delete the VM/,
  ])
    expect(terms).toHaveTextContent(text);
  // what it rules out isn't asked for
  expect(screen.queryByText("Optional deletion deadline")).toBeNull();
  expect(choice(/Spot/)).toBeNull();
  const { terms: last, values } = await create();
  expect(last).toContain("Nothing outside /home/user survives a stop");
  expect(last).toContain("Pricing: Standard");
  expect(values).toMatchObject({
    cloud_home: true,
    create_home_volume: false,
    pricing_model: "on_demand",
    allow_on_demand_fallback: false,
    ttl_minutes: null,
    stop_after_minutes: 90,
  });
  expect(values.home_volume).toBeUndefined();
}, 20_000);

it("isn't used if another place is chosen", async () => {
  const user = userEvent.setup();
  dialog();
  await waitFor(() => expect(choice(CLOUD)).toBeChecked());
  await user.click(choice(/persistent disk of its own/)!);
  expect(screen.queryByText(/survives when this VM stops/)).toBeNull();
  expect(screen.getByText("New home volume name")).toBeVisible();
  await user.click(choice(/boot disk/)!);
  expect(screen.queryByText("New home volume name")).toBeNull();
  const { values } = await create();
  expect(values).toMatchObject({
    cloud_home: false,
    create_home_volume: false,
    pricing_model: "spot",
    ttl_minutes: 60,
  });
}, 20_000);

it("isn't shown where it isn't offered", async () => {
  dialog(withoutOffer);
  expect(choice(CLOUD)).toBeNull();
  expect(
    screen.getByRole("checkbox", { name: /Persistent home volume/ }),
  ).toBeInTheDocument();
  const { values } = await create();
  expect(values.cloud_home).toBe(false);
}, 20_000);

it("isn't offered for Windows, a course's VM or another provider", () => {
  const vm = { provider: "gcp", operating_system: "linux" } as const;
  expect(cloudDriveOffer(catalog, vm)).toBe(catalog.cloud_home);
  for (const other of [
    { operating_system: "windows" as const },
    { funding_source: course },
    { provider: "nebius" as const },
  ])
    expect(cloudDriveOffer(catalog, { ...vm, ...other })).toBeUndefined();
  expect(cloudDriveOffer(withoutOffer, vm)).toBeUndefined();
});

it("is asked for by the page and by the command that it shows", async () => {
  const values = {
    ...withCloudDrive({
      name: "box",
      provider: "nebius" as const,
      operating_system: "linux" as const,
      funding_mode: "account-prepaid" as const,
      architecture: "x86_64" as const,
      region: "eu-north1",
      machine_type: "m",
      boot_disk_gb: 60,
      cloud_home: true,
      pricing_model: "spot" as const,
      allow_on_demand_fallback: true,
      ttl_minutes: 60,
      home_volume: "other",
    }),
  };
  const command = vmCreateCli({ api: "", values });
  expect(command).toContain(" --cloud-home ");
  expect(command).not.toMatch(/--spot|--ttl|--home-volume|fallback/);
  const createVm = jest.fn(async (_opts) => ({}) as ComputeVm);
  const api = { createVm } as unknown as ComputeApi;
  const keys = { vmKey: "a", volumeKey: "b", onVolumeCreated: jest.fn() };
  await createVmWithHomeVolume({ api, values, ...keys });
  expect(createVm.mock.calls[0][0]).toMatchObject({ cloud_home: true });
  const { cloud_home: _, ...other } = values;
  await createVmWithHomeVolume({ api, values: other, ...keys });
  expect(createVm.mock.calls[1][0]).not.toHaveProperty("cloud_home");
  expect(vmCreateCli({ api: "", values: other })).not.toContain("--cloud-home");
});

it("deletes a VM and its files only after its name was entered", async () => {
  const user = userEvent.setup();
  const onDelete = jest.fn(async () => {});
  const onClose = jest.fn();
  const vm = { id: "id", name: "gpu-box" } as ComputeVm;
  render(<DeleteWithCloudDrive {...{ vm, onDelete, onClose }} />);
  const shown = within(screen.getByRole("dialog"));
  expect(shown.getByRole("alert")).toHaveTextContent(
    /all their earlier saves are deleted for good. To keep them, stop the VM instead/,
  );
  const button = shown.getByRole("button", { name: "Delete VM and files" });
  const name = shown.getByRole("textbox", { name: /enter the name of the VM/ });
  await user.type(name, "gpu-bo");
  expect(button).toBeDisabled();
  await user.type(name, "x");
  await user.click(button);
  expect(onDelete).toHaveBeenCalledWith(vm);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});
