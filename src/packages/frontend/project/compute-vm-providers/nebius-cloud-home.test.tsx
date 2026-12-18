/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius with cloud /home (owner decision, Dec 16 2026): the same model as
// RunPod and Hyperstack. Without a volume, /home is in cloud storage by
// default; a stopped cloud /home VM keeps no boot disk, so it may change to
// any machine (any platform) on any cloud /home provider, and chooses its
// boot disk size at each start. Other Nebius VMs behave as before.

import "@testing-library/jest-dom";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import { catalog as baseCatalog } from "@cocalc/frontend/course/test/course-vm-template-fixture";
import {
  VmCreateModal,
  VmMachineTypeModal,
  VmStartModal,
} from "../compute-vms";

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

const nebiusCatalog: any = {
  provider: "nebius",
  entries: [
    { kind: "regions", scope: "global", payload: [{ name: "eu-north1" }] },
    {
      kind: "instance_types",
      scope: "global",
      payload: [
        {
          name: "cpu-standard-v3",
          platform: "amd-epyc-genoa",
          platform_label: "AMD Epyc Genoa",
          vcpus: 4,
          memory_gib: 16,
          gpus: 0,
          regions: ["eu-north1"],
        },
      ],
    },
    {
      kind: "prices",
      scope: "global",
      payload: [
        {
          product: "Non-GPU AMD Epyc Genoa. CPU",
          region: "eu-north1",
          price_usd: "0.012",
          unit: "vCPU hour",
        },
        {
          product: "Non-GPU AMD Epyc Genoa. RAM",
          region: "eu-north1",
          price_usd: "0.0032",
          unit: "GiB hour",
        },
        {
          product: "Network SSD disk",
          region: "eu-north1",
          price_usd: "0.0001",
          unit: "GiB hour",
        },
      ],
    },
  ],
};

const catalog = (cloud: boolean): ComputeCatalog => ({
  ...baseCatalog,
  providers: ["nebius" as any, ...baseCatalog.providers],
  operating_systems: baseCatalog.operating_systems.map((os) => ({
    ...os,
    providers:
      os.id === "linux" ? ["nebius" as any, ...os.providers] : os.providers,
  })),
  provider_catalogs: {
    ...(baseCatalog.provider_catalogs ?? {}),
    nebius: nebiusCatalog,
  } as any,
  ...(cloud ? { cloud_home_providers: ["nebius" as any] } : {}),
  defaults: {
    ...baseCatalog.defaults,
    provider: "nebius" as any,
    region: "eu-north1",
    zone: "",
    machine_type: "cpu-standard-v3",
  },
});

const vm = (metadata: Record<string, unknown>, extra: any = {}) =>
  ({
    id: "vm-id",
    name: "nb",
    provider: "nebius",
    region: "eu-north1",
    zone: null,
    machine_type: "cpu-standard-v3",
    provider_spec: { platform: "amd-epyc-genoa" },
    operating_system: "linux",
    architecture: "x86_64",
    gpu_type: null,
    gpu_count: 0,
    desired_pricing_model: "on_demand",
    funding_mode: "account-prepaid",
    boot_disk_gb: 100,
    state: "stopped",
    desired_state: "stopped",
    home_volume_id: null,
    metadata,
    ...extra,
  }) as any;

const CLOUD = { temporary_home: true, cloud_home: true };

/** /home is in cloud storage by default; its other options are one click
 * away ("Other /home options"). */
async function openHomeOptions() {
  fireEvent.click(
    await screen.findByRole("button", { name: "Other /home options" }),
  );
}

/** A GPU provider's machine fields are behind "Machine details ...". */
function openMachineDetails() {
  fireEvent.click(screen.getByRole("button", { name: /^Machine details/ }));
}

function renderCreate(useCatalog: ComputeCatalog, onCreate = jest.fn()) {
  return render(
    <VmCreateModal
      open
      catalog={useCatalog}
      volumes={[]}
      initial={
        {
          ...useCatalog.defaults,
          provider: "nebius" as any,
          provider_platform: "amd-epyc-genoa",
          name: "test-vm",
          funding_mode: "account-prepaid",
          pricing_model: "on_demand",
          allow_on_demand_fallback: false,
          boot_disk_gb: 40,
          new_home_volume_size_gb: 93,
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

describe("the create dialog for Nebius", () => {
  it("keeps /home in cloud storage by default, with a generous boot disk", async () => {
    renderCreate(catalog(true));
    await openHomeOptions();
    const cloud = await screen.findByRole("radio", {
      name: /Saved in cloud storage/,
    });
    await waitFor(() => expect(cloud).toBeChecked());
    expect(
      screen.getByRole("checkbox", { name: /Persistent home volume/ }),
    ).not.toBeChecked();
    expect(
      screen.getByText(/or, without a volume, keep \/home in cloud storage/),
    ).toBeInTheDocument();
    // no temporary /home on Nebius: the other choice is the kept boot disk
    expect(
      screen.queryByRole("radio", { name: /Temporary/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: /On the boot disk/ }),
    ).not.toBeChecked();
    expect(screen.getByText("/home in cloud storage")).toBeInTheDocument();
    expect(
      screen.getByText(/\/home is restored onto the boot disk at every start/),
    ).toBeInTheDocument();
    openMachineDetails();
    await waitFor(() =>
      expect(screen.getByRole("spinbutton", { name: /Boot disk/ })).toHaveValue(
        "100",
      ),
    );
  });

  it("the boot disk choice stays chosen, with a kept boot disk (as before)", async () => {
    const user = userEvent.setup();
    renderCreate(catalog(true));
    await openHomeOptions();
    const cloud = await screen.findByRole("radio", {
      name: /Saved in cloud storage/,
    });
    await waitFor(() => expect(cloud).toBeChecked());
    const bootDisk = screen.getByRole("radio", { name: /On the boot disk/ });
    await user.click(bootDisk);
    await waitFor(() => expect(bootDisk).toBeChecked());
    expect(cloud).not.toBeChecked();
    expect(
      screen.queryByText("/home in cloud storage"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Boot disks cannot currently be enlarged/),
    ).toBeInTheDocument();
  });

  it("the confirmation says each start creates a new boot disk, of a size chosen then", async () => {
    const user = userEvent.setup();
    renderCreate(catalog(true));
    await openHomeOptions();
    const cloud = await screen.findByRole("radio", {
      name: /Saved in cloud storage/,
    });
    await waitFor(() => expect(cloud).toBeChecked());
    await user.click(screen.getByRole("button", { name: "Create VM" }));
    expect(
      await screen.findByText(
        "Each start creates a new boot disk; you can change its size when starting.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/boot disk size cannot currently be changed/),
    ).not.toBeInTheDocument();
  });

  it("(control) with /home on the kept boot disk, its size can't change", async () => {
    const user = userEvent.setup();
    renderCreate(catalog(true));
    await openHomeOptions();
    const cloud = await screen.findByRole("radio", {
      name: /Saved in cloud storage/,
    });
    await waitFor(() => expect(cloud).toBeChecked());
    const bootDisk = screen.getByRole("radio", { name: /On the boot disk/ });
    await user.click(bootDisk);
    await waitFor(() => expect(bootDisk).toBeChecked());
    await user.click(screen.getByRole("button", { name: "Create VM" }));
    expect(
      await screen.findByText(
        "The boot disk size cannot currently be changed after creation.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Each start creates a new boot disk/),
    ).not.toBeInTheDocument();
  });

  it("(control) without cloud /home on the site, as before: no choice", async () => {
    renderCreate(catalog(false));
    await screen.findByRole("checkbox", { name: /Persistent home volume/ });
    expect(
      screen.queryByRole("radio", { name: /Saved in cloud storage/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Temporary \/home: erased/),
    ).not.toBeInTheDocument();
  });
});

function openMachines() {
  fireEvent.mouseDown(within(screen.getByRole("dialog")).getByRole("combobox"));
}

describe("changing the machine of a stopped Nebius VM", () => {
  it("a cloud /home VM lists Nebius machines anywhere, and saves the platform", async () => {
    const onSave = jest.fn(async () => {});
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD, { machine_type: "old-preset" })}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );
    expect(
      screen.getByText("Any Nebius machine, in any region"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/\/home is restored onto the boot disk/),
    ).toBeInTheDocument();
    openMachines();
    await screen.findAllByRole("option");
    const options = Array.from(
      document.querySelectorAll(".ant-select-item-option"),
    ) as HTMLElement[];
    const offered = options.find(
      (o) =>
        /^eu-north1: /.test(o.textContent ?? "") &&
        !/current/.test(o.textContent ?? ""),
    );
    expect(offered).toBeDefined();
    fireEvent.click(offered!);
    await userEvent.click(
      screen.getByRole("button", { name: "Change machine type" }),
    );
    expect(onSave).toHaveBeenCalledWith(
      "cpu-standard-v3",
      undefined,
      undefined,
      "amd-epyc-genoa",
    );
  });

  it("(control) a Nebius VM with /home on its boot disk stays in its region", () => {
    render(
      <VmMachineTypeModal
        vm={vm({})}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(
      screen.getByText("This VM remains in eu-north1"),
    ).toBeInTheDocument();
  });
});

describe("a VM whose current machine is no longer offered", () => {
  // e.g. the server left it out of the catalog: a Nebius quota has no room
  const optionTexts = () =>
    Array.from(document.querySelectorAll(".ant-select-item-option")).map(
      (o) => o.textContent ?? "",
    );

  it("a cloud /home VM still lists it, marked as not offered now", async () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD, { machine_type: "old-preset" })}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    openMachines();
    await screen.findAllByRole("option");
    expect(optionTexts()).toContainEqual(
      expect.stringMatching(/old-preset.*not offered now/),
    );
    // keeping it is no change
    expect(
      screen.getByRole("button", { name: "Change machine type" }),
    ).toBeDisabled();
  });

  it("so does a VM that stays in its region, instead of a raw value", async () => {
    render(
      <VmMachineTypeModal
        vm={vm({}, { machine_type: "old-preset" })}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    openMachines();
    await screen.findAllByRole("option");
    expect(optionTexts()).toContainEqual(
      expect.stringMatching(/^old-preset.*not offered now/),
    );
    expect(optionTexts()).toContainEqual(
      expect.stringMatching(/cpu-standard-v3/),
    );
  });
});

describe("starting a stopped cloud /home Nebius VM", () => {
  it("chooses the boot disk size, and starts with it only when changed", async () => {
    const user = userEvent.setup();
    const onStart = jest.fn(async () => true);
    render(
      <VmStartModal
        vm={vm(CLOUD)}
        catalog={catalog(true)}
        onCancel={jest.fn()}
        onStart={onStart}
      />,
    );
    const size = screen.getByRole("spinbutton", { name: "Boot disk (GB)" });
    expect(size).toHaveValue("100");
    await user.clear(size);
    await user.type(size, "250");
    await user.click(screen.getByRole("button", { name: "Start VM" }));
    expect(onStart).toHaveBeenCalledWith(expect.anything(), null, 250);
  });

  it("an unchanged size is not sent", async () => {
    const onStart = jest.fn(async () => true);
    render(
      <VmStartModal
        vm={vm(CLOUD)}
        catalog={catalog(true)}
        onCancel={jest.fn()}
        onStart={onStart}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Start VM" }));
    expect((onStart.mock.calls[0] as any[]).length).toBe(2);
  });

  it("(control) a Nebius VM keeping its boot disk has no size to choose", () => {
    render(
      <VmStartModal
        vm={vm({})}
        catalog={catalog(true)}
        onCancel={jest.fn()}
        onStart={jest.fn()}
      />,
    );
    expect(
      screen.queryByRole("spinbutton", { name: "Boot disk (GB)" }),
    ).toBeNull();
  });
});

// the live test found no Nebius GPU machine under "GPU" in the machine
// dialog: Nebius options did not say how many GPUs they have
const gpuCatalog = (): ComputeCatalog => {
  const base: any = catalog(true);
  const [regions, types, prices] = nebiusCatalog.entries;
  return {
    ...base,
    provider_catalogs: {
      ...base.provider_catalogs,
      nebius: {
        ...nebiusCatalog,
        entries: [
          regions,
          {
            ...types,
            payload: [
              ...types.payload,
              {
                name: "1gpu-8vcpu-32gb",
                platform: "gpu-l40s-a",
                platform_label: "L40S PCIe",
                vcpus: 8,
                memory_gib: 32,
                gpus: 1,
                gpu_label: "L40S",
                regions: ["eu-north1"],
              },
            ],
          },
          {
            ...prices,
            payload: [
              ...prices.payload,
              ...["CPU", "RAM", "GPU"].map((part) => ({
                product: `NVIDIA® L40S PCIe with Intel Ice Lake. ${part}`,
                region: "eu-north1",
                price_usd: part === "GPU" ? "1.2" : "0.01",
                unit:
                  part === "GPU"
                    ? "GPU hour"
                    : part === "RAM"
                      ? "GiB hour"
                      : "vCPU hour",
              })),
            ],
          },
        ],
      },
    },
  };
};

describe("the machine dialog's GPU and CPU lists, for Nebius", () => {
  const optionTexts = () =>
    Array.from(document.querySelectorAll(".ant-select-item-option")).map(
      (o) => o.textContent ?? "",
    );

  it("lists Nebius GPU machines under GPU, and CPU machines under CPU", async () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD)}
        catalog={gpuCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    const kind = screen.getByRole("radiogroup", { name: "Machine kind" });
    // a CPU VM starts with CPU machines
    expect(within(kind).getByRole("radio", { name: "CPU" })).toBeChecked();
    openMachines();
    await screen.findAllByRole("option");
    expect(optionTexts().some((t) => /L40S/.test(t))).toBe(false);
    expect(optionTexts().some((t) => /cpu-standard-v3/.test(t))).toBe(true);

    fireEvent.click(within(kind).getByRole("radio", { name: "GPU" }));
    openMachines();
    await waitFor(() =>
      expect(optionTexts().some((t) => /^eu-north1: .*L40S/.test(t))).toBe(
        true,
      ),
    );
    // (the VM's current CPU machine stays listed: it is the selection)
  });
});

// one preset name, offered on two platforms at different prices
const twoPlatformCatalog = (): ComputeCatalog => {
  const base: any = catalog(true);
  const [regions, types, prices] = nebiusCatalog.entries;
  return {
    ...base,
    provider_catalogs: {
      ...base.provider_catalogs,
      nebius: {
        ...nebiusCatalog,
        entries: [
          regions,
          {
            ...types,
            payload: [
              ...types.payload,
              {
                ...types.payload[0],
                platform: "intel-ice-lake",
                platform_label: "Intel Ice Lake",
              },
            ],
          },
          {
            ...prices,
            payload: [
              ...prices.payload,
              {
                product: "Non-GPU Intel Ice Lake. CPU",
                region: "eu-north1",
                price_usd: "1",
                unit: "vCPU hour",
              },
              {
                product: "Non-GPU Intel Ice Lake. RAM",
                region: "eu-north1",
                price_usd: "0.0032",
                unit: "GiB hour",
              },
            ],
          },
        ],
      },
    },
  };
};

describe("the machine dialog's running cost, for a preset on two platforms", () => {
  it("is the price on the VM's own platform, not the first one listed", () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD, { provider_spec: { platform: "intel-ice-lake" } })}
        catalog={twoPlatformCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    // 4 vCPU at $1 on Intel Ice Lake (at $0.012 on AMD Epyc Genoa)
    expect(screen.getByRole("dialog")).toHaveTextContent(/VM\$4\.\d\d\/hr/);
  });

  it("(control) on the other platform, its price", () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD)}
        catalog={twoPlatformCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(screen.getByRole("dialog")).toHaveTextContent(/VM\$0\.\d\d\/hr/);
  });
});

describe("the machine dialog of a running VM", () => {
  it("disables the machine controls and says to stop the VM first", () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD, { state: "ready", desired_state: "running" })}
        catalog={gpuCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText("Stop nb first to change its machine type."),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("combobox")).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Change machine type" }),
    ).toBeDisabled();
  });

  it("so does one that is stopping (a stop requested)", () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD, { state: "ready", desired_state: "stopped" })}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(
      screen.getByText("Stop nb first to change its machine type."),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("dialog")).getByRole("combobox"),
    ).toBeDisabled();
  });

  it("(control) a stopped VM's controls are enabled, with no alert", () => {
    render(
      <VmMachineTypeModal
        vm={vm(CLOUD)}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(screen.queryByText(/first to change its machine type/)).toBeNull();
    expect(
      within(screen.getByRole("dialog")).getByRole("combobox"),
    ).toBeEnabled();
  });
});

describe("the /home choice without a volume", () => {
  it("is a named radio group", async () => {
    renderCreate(catalog(true));
    await openHomeOptions();
    const group = await screen.findByRole("radiogroup", {
      name: "Without a volume, /home is",
    });
    expect(
      within(group).getByRole("radio", { name: /Saved in cloud storage/ }),
    ).toBeInTheDocument();
    expect(
      within(group).getByRole("radio", { name: /On the boot disk/ }),
    ).toBeInTheDocument();
  });
});

describe("the Start dialog's boot disk size", () => {
  it("an invalid size is marked invalid, with its error tied to the input", async () => {
    const user = userEvent.setup();
    render(
      <VmStartModal
        vm={vm(CLOUD)}
        catalog={catalog(true)}
        onCancel={jest.fn()}
        onStart={jest.fn()}
      />,
    );
    const size = screen.getByRole("spinbutton", { name: "Boot disk (GB)" });
    expect(size).toHaveAttribute("aria-invalid", "false");
    expect(size).toHaveAccessibleDescription(
      /Each start creates a new boot disk/,
    );
    await user.clear(size);
    expect(size).toHaveAttribute("aria-invalid", "true");
    expect(size).toHaveAccessibleDescription(
      /^Enter a whole number from \d+ to \d+ GB\.$/,
    );
    expect(screen.getByRole("button", { name: "Start VM" })).toBeDisabled();
  });
});
