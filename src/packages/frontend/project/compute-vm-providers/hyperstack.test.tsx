import userEvent from "@testing-library/user-event";
/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack in the VM dialogs: its catalog machines, a required /home
// volume that can't be enlarged, a boot disk fixed by the machine, and a
// stop that keeps only /home (so the stopped price is the volume's).

import "@testing-library/jest-dom";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import { catalog as baseCatalog } from "@cocalc/frontend/course/test/course-vm-template-fixture";
import {
  CapacityAlternatives,
  capacityAlternatives,
  VmCreateModal,
  VmMachineTypeModal,
  VolumeEnlargeButton,
} from "../compute-vms";
import {
  getComputeVmProviderUi,
  stopKeepsHomeOnlyNote,
  volumeResizeNote,
} from ".";
import {
  HyperstackCapacityPicker,
  hyperstackCatalogMachines,
  hyperstackComputeVmUi as ui,
  hyperstackStockLabel,
  hyperstackVolumeUsdPerGbHour,
} from "./hyperstack";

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

const machine = (overrides: any) => ({
  cpu: 8,
  ram_gb: 32,
  disk_gb: 100,
  ephemeral_gb: 0,
  gpu_type: null,
  gpu_count: 0,
  stock: "available",
  in_stock: true,
  customer_usd_per_hour: 0.5,
  ...overrides,
});

const hostCatalog: any = {
  provider: "hyperstack",
  entries: [
    {
      kind: "regions",
      scope: "global",
      payload: [{ name: "CANADA-1" }, { name: "NORWAY-1" }],
    },
    {
      kind: "machines",
      scope: "global",
      payload: [
        machine({ name: "n1-cpu-medium", region: "CANADA-1" }),
        machine({
          name: "n3-A100x1",
          region: "CANADA-1",
          cpu: 28,
          ram_gb: 120,
          gpu_type: "A100-80G-PCIe",
          gpu_count: 1,
          stock: "25+",
          customer_usd_per_hour: 1.76,
        }),
        machine({
          name: "n3-A100x2",
          region: "CANADA-1",
          cpu: 56,
          ram_gb: 240,
          disk_gb: 200,
          gpu_type: "A100-80G-PCIe",
          gpu_count: 2,
          stock: "0",
          in_stock: false,
          customer_usd_per_hour: 3.5,
        }),
        machine({ name: "n1-cpu-large", region: "NORWAY-1", cpu: 16 }),
      ],
    },
    {
      kind: "volume_price",
      scope: "global",
      payload: { customer_usd_per_gb_hour: 0.0001 },
    },
  ],
};

const selection = (overrides: any = {}) => ({
  region: "CANADA-1",
  machine_type: "n1-cpu-medium",
  ...overrides,
});

describe("hyperstack adapter", () => {
  it("is registered", () => {
    expect(getComputeVmProviderUi("hyperstack")).toBe(ui);
  });

  it("reads machines, stock and the volume price from the catalog", () => {
    expect(hyperstackCatalogMachines(hostCatalog)).toHaveLength(4);
    expect(hyperstackVolumeUsdPerGbHour(hostCatalog)).toBe(0.0001);
    const [cpu, a100, a100x2] = hyperstackCatalogMachines(hostCatalog);
    expect(hyperstackStockLabel(cpu)).toBe("in stock");
    expect(hyperstackStockLabel(a100)).toBe("25+ in stock");
    expect(hyperstackStockLabel(a100x2)).toBe("none in stock");
  });

  it("offers the region's machines in stock, with GPUs, disk, stock and price", () => {
    const options = ui.machineOptions(hostCatalog, selection());
    expect(options.map((o) => o.value)).toEqual(["n1-cpu-medium", "n3-A100x1"]);
    expect(options[1].label).toBe(
      "n3-A100x1 · 1× A100-80G-PCIe · 28 vCPU · 120 GB RAM · 100 GB boot disk · 25+ in stock · $1.76/hour",
    );
    expect(
      ui.regionOptions(hostCatalog, selection()).map((o) => o.value),
    ).toEqual(["CANADA-1", "NORWAY-1"]);
  });

  it("lets a stopped VM change to any machine in its region, other GPUs too", () => {
    const options = ui.machineChangeOptions(hostCatalog, selection(), {
      architecture: "x86_64",
      gpu_type: null,
      gpu_count: 0,
    });
    expect(options.map((o) => o.value)).toEqual(["n1-cpu-medium", "n3-A100x1"]);
  });

  it("fixes the boot disk to the machine's", () => {
    expect(
      ui.minimumBootDiskGb(
        hostCatalog,
        selection({ machine_type: "n3-A100x2" }),
      ),
    ).toBe(200);
    expect(
      ui.machinePatch(hostCatalog, selection(), "n3-A100x1", {
        bootDiskGb: 20,
      }),
    ).toMatchObject({
      machine_type: "n3-A100x1",
      boot_disk_gb: 100,
      gpu_type: "A100-80G-PCIe",
      gpu_count: 1,
    });
  });

  it("prices the machine and the /home volume", () => {
    expect(
      ui.machinePriceEstimate?.(hostCatalog, selection(), {} as any)
        ?.usd_per_hour,
    ).toBe(0.5);
    expect(
      ui.persistentDiskPriceEstimate(
        hostCatalog,
        { region: "CANADA-1", disk_gb: 50 },
        {} as any,
      )?.usd_per_hour,
    ).toBeCloseTo(0.005, 10);
  });

  it("states that volumes can't be enlarged and what a stop keeps", () => {
    expect(volumeResizeNote("hyperstack")).toBe(
      "Volumes from Hyperstack can't be enlarged later; choose the size you need.",
    );
    expect(stopKeepsHomeOnlyNote("hyperstack", 50)).toBe(
      "Stopping deletes the server; only /home (50 GB) is kept, and the system disk is fresh on each start.",
    );
    // (control) GCP and Nebius
    for (const provider of ["gcp", "nebius"]) {
      expect(volumeResizeNote(provider)).toBeUndefined();
      expect(stopKeepsHomeOnlyNote(provider, 50)).toBeUndefined();
    }
  });
});

const catalog: ComputeCatalog = {
  ...baseCatalog,
  providers: ["hyperstack" as any, ...baseCatalog.providers],
  operating_systems: baseCatalog.operating_systems.map((os) => ({
    ...os,
    providers:
      os.id === "linux" ? ["hyperstack" as any, ...os.providers] : os.providers,
  })),
  provider_catalogs: {
    ...(baseCatalog.provider_catalogs ?? {}),
    hyperstack: hostCatalog,
  } as any,
  defaults: {
    ...baseCatalog.defaults,
    provider: "hyperstack" as any,
    region: "CANADA-1",
    zone: "",
    machine_type: "n1-cpu-medium",
  },
};

function renderCreate(onCreate = jest.fn(), useCatalog = catalog) {
  return render(
    <VmCreateModal
      open
      catalog={useCatalog}
      volumes={[]}
      initial={
        {
          ...catalog.defaults,
          provider: "hyperstack" as any,
          name: "test-vm",
          funding_mode: "account-prepaid",
          pricing_model: "on_demand",
          allow_on_demand_fallback: false,
          boot_disk_gb: 100,
          new_home_volume_size_gb: 50,
        } as any
      }
      projectSshPublicKey={null}
      sshKeys={[]}
      saving={false}
      preferredR2Region={undefined}
      onCancel={jest.fn()}
      onCreate={onCreate}
    />,
  );
}

describe("the create dialog for Hyperstack", () => {
  it("has /home on by default, says it can't be enlarged, and what a stop keeps", async () => {
    renderCreate();
    const home = screen.getByRole("checkbox", {
      name: /Persistent home volume mounted at/,
    });
    await waitFor(() => expect(home).toBeChecked());
    expect(home).toBeEnabled();
    expect(
      screen.getByText(/recommended: without it, \/home is erased every time/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Temporary /home: erased every time this VM stops"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Volumes from Hyperstack can't be enlarged later; choose the size you need.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Stopping deletes the server; only \/home \(50 GB\) is kept/,
      ),
    ).toBeInTheDocument();
  });

  it("allows a temporary /home only after an explicit confirmation, and says so before creating", async () => {
    const user = userEvent.setup();
    const onCreate = jest.fn();
    renderCreate(onCreate);
    const home = screen.getByRole("checkbox", {
      name: /Persistent home volume mounted at/,
    });
    await waitFor(() => expect(home).toBeChecked());
    await user.click(home);
    // stays off (the default does not switch it back on)
    await waitFor(() => expect(home).not.toBeChecked());
    expect(
      screen.getByText("Temporary /home: erased every time this VM stops"),
    ).toBeVisible();
    expect(
      screen.queryByText(/only \/home \(50 GB\) is kept/),
    ).not.toBeInTheDocument();
    // not without the confirmation
    await user.click(screen.getByRole("button", { name: "Create VM" }));
    expect(
      await screen.findByText(
        "Confirm that /home is erased every time this VM stops, or keep a home volume.",
      ),
    ).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole("checkbox", {
        name: "I understand that everything in /home is erased every time this VM stops.",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Create VM" }));
    expect(
      await screen.findByText(
        "/home is temporary: everything in it is erased every time this VM stops.",
      ),
    ).toBeInTheDocument();
    const confirm = screen
      .getAllByRole("button", { name: "Create VM" })
      .find((button) => button.closest(".ant-popconfirm, .ant-popover"));
    await user.click(confirm!);
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      temporary_home: true,
      create_home_volume: false,
    });
    expect(onCreate.mock.calls[0][0].home_volume).toBeFalsy();
  });

  it("(control) turning /home back on removes the warning", async () => {
    const user = userEvent.setup();
    renderCreate();
    const home = screen.getByRole("checkbox", {
      name: /Persistent home volume mounted at/,
    });
    await waitFor(() => expect(home).toBeChecked());
    await user.click(home);
    await user.click(home);
    expect(home).toBeChecked();
    expect(
      screen.queryByText("Temporary /home: erased every time this VM stops"),
    ).not.toBeInTheDocument();
  });

  it("keeps /home in cloud storage by default where the site has it, with no erase warning", async () => {
    const user = userEvent.setup();
    const onCreate = jest.fn();
    renderCreate(onCreate, {
      ...catalog,
      cloud_home_providers: ["hyperstack" as any],
    });
    // the simple view: one line saying /home is saved to the cloud
    expect(
      await screen.findByText("/home is saved to the cloud."),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Other /home options" }),
    );
    const home = screen.getByRole("checkbox", {
      name: /Persistent home volume mounted at/,
    });
    expect(home).not.toBeChecked();
    // the volume's label doesn't claim /home would be erased without it
    expect(
      screen.queryByText(/recommended: without it, \/home is erased/),
    ).not.toBeInTheDocument();
    const cloud = screen.getByRole("radio", { name: /Saved in cloud storage/ });
    expect(cloud).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /Temporary: erased every time/ }),
    ).not.toBeChecked();
    // (the boot disk note, with the machine details)
    await user.click(screen.getByRole("button", { name: /^Machine details/ }));
    expect(screen.getByText("/home in cloud storage")).toBeVisible();
    expect(
      screen.queryByText("Temporary /home: erased every time this VM stops"),
    ).not.toBeInTheDocument();
    // (a volume is still one of the options; then there is no /home choice)
    await user.click(home);
    expect(home).toBeChecked();
    expect(
      screen.queryByRole("radio", { name: /Saved in cloud storage/ }),
    ).not.toBeInTheDocument();
    await user.click(home);
    expect(
      screen.getByRole("radio", { name: /Saved in cloud storage/ }),
    ).toBeChecked();
    // no erase confirmation needed
    await user.click(screen.getByRole("button", { name: "Create VM" }));
    expect(
      await screen.findByText(
        /cloud storage \(restored at start, saved every 15 minutes and at stop\)/,
      ),
    ).toBeInTheDocument();
    const confirm = screen
      .getAllByRole("button", { name: "Create VM" })
      .find((button) => button.closest(".ant-popconfirm, .ant-popover"));
    await user.click(confirm!);
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      cloud_home: true,
      temporary_home: false,
      create_home_volume: false,
    });
  });

  it("choosing Temporary instead of cloud /home brings back the warning and its confirmation", async () => {
    const user = userEvent.setup();
    renderCreate(jest.fn(), {
      ...catalog,
      cloud_home_providers: ["hyperstack" as any],
    });
    await user.click(
      await screen.findByRole("button", { name: "Other /home options" }),
    );
    const temporary = screen.getByRole("radio", {
      name: /Temporary: erased every time/,
    });
    // keyboard: arrows move within the radio group
    screen.getByRole("radio", { name: /Saved in cloud storage/ }).focus();
    await user.keyboard("{ArrowDown}");
    expect(temporary).toBeChecked();
    expect(
      screen.getByText("Temporary /home: erased every time this VM stops"),
    ).toBeVisible();
    expect(
      screen.queryByText("/home in cloud storage"),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create VM" }));
    expect(
      await screen.findByText(
        "Confirm that /home is erased every time this VM stops, or keep a home volume.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the machine's boot disk read-only", async () => {
    renderCreate();
    expect(
      await screen.findByText("Boot disk: 100 GB (fixed by the machine type)"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("spinbutton", { name: "Boot disk (GB)" }),
    ).toBeNull();
  });

  it("quotes the server plus /home, and /home alone while stopped", async () => {
    renderCreate();
    // running: $0.50 + 50 GB x $0.0001 = $0.505/hour; stopped: $0.005/hour
    const button = await screen.findByRole("button", {
      name: /Estimated price: \$0\.51\/hr.* · stopped: \$3\.65\/mo/,
    });
    expect(button).toBeInTheDocument();
    expect(button).not.toHaveTextContent("stopped: $0.00");
  });
});

describe("the Enlarge action", () => {
  const volume = (provider: string) =>
    ({
      id: "v",
      name: "home",
      provider,
      state: "ready",
      attachment_state: "detached",
      metadata: {},
    }) as any;

  it("is disabled with its reason where volumes can't be enlarged", () => {
    render(
      <VolumeEnlargeButton volume={volume("hyperstack")} onClick={jest.fn()} />,
    );
    const button = screen.getByRole("button", {
      name: "Enlarge home: Volumes from Hyperstack can't be enlarged later; choose the size you need.",
    });
    expect(button).toBeDisabled();
  });

  it("shows its reason on hover, although it is disabled", async () => {
    render(
      <VolumeEnlargeButton volume={volume("hyperstack")} onClick={jest.fn()} />,
    );
    const button = screen.getByRole("button", { name: /^Enlarge home:/ });
    fireEvent.mouseEnter(button.parentElement!);
    expect(
      await screen.findByText(
        "Volumes from Hyperstack can't be enlarged later; choose the size you need.",
      ),
    ).toBeInTheDocument();
  });

  it("(control) is enabled for GCP volumes", () => {
    render(<VolumeEnlargeButton volume={volume("gcp")} onClick={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Enlarge" })).toBeEnabled();
  });
});

describe("the machine change dialog for Hyperstack", () => {
  // a machine whose name sorts first but whose price is highest
  const pricierCatalog: any = {
    ...catalog,
    provider_catalogs: {
      hyperstack: {
        ...hostCatalog,
        entries: hostCatalog.entries.map((e: any) =>
          e.kind === "machines"
            ? {
                ...e,
                payload: [
                  ...e.payload,
                  machine({
                    name: "a1-pricey",
                    region: "CANADA-1",
                    customer_usd_per_hour: 9,
                  }),
                ],
              }
            : e,
        ),
      },
    },
  };
  const vm = {
    id: "vm-id",
    name: "hs",
    provider: "hyperstack",
    region: "CANADA-1",
    zone: null,
    machine_type: "n1-cpu-medium",
    operating_system: "linux",
    architecture: "x86_64",
    gpu_type: null,
    gpu_count: 0,
    desired_pricing_model: "on_demand",
    funding_mode: "account-prepaid",
    boot_disk_gb: 100,
    state: "stopped",
    desired_state: "stopped",
  } as any;

  it("lists machines cheapest first", async () => {
    render(
      <VmMachineTypeModal
        vm={vm}
        catalog={pricierCatalog}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    fireEvent.mouseDown(
      within(screen.getByRole("dialog")).getByRole("combobox"),
    );
    await screen.findAllByTitle(/^n1-cpu-medium/);
    const order = Array.from(
      document.querySelectorAll(".ant-select-item-option"),
    ).map((el) => el.getAttribute("title") ?? el.textContent ?? "");
    const at = (re: RegExp) => order.findIndex((t) => re.test(t));
    // a1-pricey sorts first by name but costs the most
    expect(at(/^n1-cpu-medium/)).toBeGreaterThan(-1);
    expect(at(/^n1-cpu-medium/)).toBeLessThan(at(/^a1-pricey/));
  });

  it("quotes another machine in the region and allows the change", async () => {
    const onSave = jest.fn(async () => {});
    render(
      <VmMachineTypeModal
        vm={vm}
        catalog={pricierCatalog}
        saving={false}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );
    const dialog = screen.getByRole("dialog");
    const change = within(dialog).getByRole("button", {
      name: "Change machine type",
    });
    expect(change).toBeDisabled(); // nothing changed yet
    // a CPU VM lists CPU machines first; GPU machines are one click away
    fireEvent.mouseDown(within(dialog).getByRole("combobox"));
    expect(screen.queryByTitle(/^n3-A100x1 · 1× A100-80G-PCIe/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("radio", { name: "GPU" }));
    // only CANADA-1 machines in stock are offered
    fireEvent.mouseDown(within(dialog).getByRole("combobox"));
    expect(
      await screen.findByTitle(/^n3-A100x1 · 1× A100-80G-PCIe/),
    ).toBeInTheDocument();
    expect(screen.queryByTitle(/^n1-cpu-large/)).toBeNull();
    // always cheapest first; there is no other ordering to choose
    expect(within(dialog).queryByText("Sort by price")).toBeNull();
    const order = Array.from(
      document.querySelectorAll(".ant-select-item-option"),
    ).map((el) => el.getAttribute("title") ?? el.textContent);
    const at = (re: RegExp) => order.findIndex((t) => re.test(t ?? ""));
    expect(at(/^n3-A100x1/)).toBeGreaterThan(-1);
    expect(at(/^a1-pricey/)).toBe(-1); // a CPU machine

    fireEvent.click(screen.getByTitle(/^n3-A100x1 · 1× A100-80G-PCIe/));
    await waitFor(() => expect(change).toBeEnabled());
    expect(
      within(dialog).getByText(/running cost after change/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/next start creates a new server/),
    ).toBeInTheDocument();
    fireEvent.click(change);
    expect(onSave).toHaveBeenCalledWith("n3-A100x1");
  });
});

describe("the Hyperstack machine picker", () => {
  it("groups GPU and CPU-only machines, cheapest first, with their specs", async () => {
    render(
      <HyperstackCapacityPicker
        catalog={hostCatalog}
        selection={selection() as any}
        onSelect={jest.fn()}
      />,
    );
    fireEvent.mouseDown(
      screen.getByRole("combobox", { name: "Hyperstack machine" }),
    );
    expect(await screen.findByText("GPU machines")).toBeInTheDocument();
    expect(screen.getByText("CPU-only machines")).toBeInTheDocument();
    // a machine's specs are on their own line, its price beside it
    expect(
      screen.getByText(
        "1× A100-80G-PCIe · 28 vCPU · 120 GB RAM · 100 GB boot disk · 25+ in stock",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("$1.76/hour").length).toBeGreaterThan(0);
  });
});

describe("the machine change dialog while running", () => {
  it("says to stop the VM first and allows no change", () => {
    render(
      <VmMachineTypeModal
        vm={
          {
            id: "vm-id",
            name: "hs",
            provider: "hyperstack",
            region: "CANADA-1",
            machine_type: "n1-cpu-medium",
            operating_system: "linux",
            architecture: "x86_64",
            gpu_count: 0,
            desired_pricing_model: "on_demand",
            boot_disk_gb: 100,
            state: "ready",
            desired_state: "running",
          } as any
        }
        catalog={catalog}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText("Stop hs first to change its machine type."),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Change machine type" }),
    ).toBeDisabled();
  });
});

describe("ways out of no capacity", () => {
  const stopped = (machine_type: string, gpu_type: string | null) =>
    ({
      provider: "hyperstack",
      region: "CANADA-1",
      machine_type,
      gpu_type,
      operating_system: "linux",
      architecture: "x86_64",
      desired_pricing_model: "on_demand",
    }) as any;

  it("offers the region's other machines in stock, the same GPU first", () => {
    const pricier: any = {
      ...catalog,
      provider_catalogs: {
        hyperstack: {
          ...hostCatalog,
          entries: hostCatalog.entries.map((e: any) =>
            e.kind === "machines"
              ? {
                  ...e,
                  payload: [
                    ...e.payload,
                    machine({
                      name: "n3-A100x1-bigroot",
                      region: "CANADA-1",
                      gpu_type: "A100-80G-PCIe",
                      gpu_count: 1,
                      customer_usd_per_hour: 1.8,
                    }),
                  ],
                }
              : e,
          ),
        },
      },
    };
    // never the VM's own machine, nor one out of stock (n3-A100x2), nor
    // another region's (n1-cpu-large); the same GPU before a cheaper CPU one
    expect(
      capacityAlternatives(stopped("n3-A100x1", "A100-80G-PCIe"), pricier).map(
        (o) => o.value,
      ),
    ).toEqual(["n3-A100x1-bigroot", "n1-cpu-medium"]);
  });

  it("for a GPU VM, offers other GPUs before cheaper CPU machines, and says which have no GPU", () => {
    const l40 = { ...stopped("n3-L40x1", "L40"), name: "hs2" };
    // no L40 in stock: the A100 first although the CPU machine is cheaper
    expect(capacityAlternatives(l40, catalog).map((o) => o.value)).toEqual([
      "n3-A100x1",
      "n1-cpu-medium",
    ]);
    const onSwitch = jest.fn();
    render(
      <CapacityAlternatives vm={l40} catalog={catalog} onSwitch={onSwitch} />,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons[0]).not.toHaveTextContent("no GPU");
    expect(buttons[1]).toHaveTextContent(
      /n1-cpu-medium \(no GPU, .*\) and start/,
    );
    fireEvent.click(buttons[1]);
    expect(onSwitch).toHaveBeenCalledWith(l40, "n1-cpu-medium");
  });

  it("(control) a CPU VM's alternatives are just the cheapest, unlabeled", () => {
    const cpu = stopped("n1-cpu-large", null);
    expect(capacityAlternatives(cpu, catalog).map((o) => o.value)).toEqual([
      "n1-cpu-medium",
      "n3-A100x1",
    ]);
    render(
      <CapacityAlternatives vm={cpu} catalog={catalog} onSwitch={jest.fn()} />,
    );
    expect(screen.queryByText(/no GPU/)).toBeNull();
  });
});
