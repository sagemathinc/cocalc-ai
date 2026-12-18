/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A stopped RunPod VM whose /home is in cloud storage can change to any
// machine in any region: nothing of it is tied to a location.

import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComputeCatalog } from "@cocalc/conat/hub/api/compute";
import { catalog as baseCatalog } from "@cocalc/frontend/course/test/course-vm-template-fixture";
import { VmMachineTypeModal } from "../compute-vms";

const machine = (over: Record<string, unknown>) => ({
  name: "rtx-a4000-x1",
  region: "EU-RO-1",
  cpu: 8,
  ram_gb: 31,
  disk_gb: 40,
  gpu_type: "RTX A4000",
  gpu_count: 1,
  gpu_memory_gb: 16,
  stock: "LOW",
  in_stock: true,
  customer_usd_per_hour: 0.26,
  ...over,
});

const hostCatalog: any = {
  provider: "runpod",
  entries: [
    {
      kind: "regions",
      scope: "global",
      payload: [{ name: "EU-RO-1" }, { name: "US-TX-3" }],
    },
    {
      kind: "machines",
      scope: "global",
      payload: [
        machine({}),
        machine({ name: "l4-x1", gpu_type: "L4", customer_usd_per_hour: 0.4 }),
        machine({
          name: "l4-x1",
          gpu_type: "L4",
          region: "US-TX-3",
          customer_usd_per_hour: 0.39,
        }),
      ],
    },
    {
      kind: "volume_price",
      scope: "global",
      payload: { customer_usd_per_gb_hour: 0.0001 },
    },
  ],
};

const catalog = (cloud: boolean): ComputeCatalog => ({
  ...baseCatalog,
  providers: ["runpod" as any, ...baseCatalog.providers],
  provider_catalogs: {
    ...(baseCatalog.provider_catalogs ?? {}),
    runpod: hostCatalog,
  } as any,
  ...(cloud ? { cloud_home_providers: ["runpod" as any] } : {}),
});

const vm = (metadata: Record<string, unknown>) =>
  ({
    id: "vm-id",
    name: "rp",
    provider: "runpod",
    region: "EU-RO-1",
    zone: null,
    machine_type: "rtx-a4000-x1",
    operating_system: "linux",
    architecture: "x86_64",
    gpu_type: "RTX A4000",
    gpu_count: 1,
    desired_pricing_model: "on_demand",
    funding_mode: "account-prepaid",
    boot_disk_gb: 40,
    state: "stopped",
    desired_state: "stopped",
    home_volume_id: null,
    metadata,
  }) as any;

// The GPU machines of the change dialog: the same picker as the create
// dialog, a radio group (all of them listed).
async function machineRadios(): Promise<HTMLElement[]> {
  const dialog = screen.getByRole("dialog");
  const showAll = within(dialog).queryByRole("button", {
    name: /^Show all \d+ GPU machines$/,
  });
  if (showAll) await userEvent.click(showAll);
  const group = within(dialog).getByRole("radiogroup", { name: "GPU machine" });
  return within(group).getAllByRole("radio");
}

function machineRow(radio: HTMLElement): string {
  return radio.closest("label")?.textContent ?? "";
}

async function chooseMachine(pattern: RegExp) {
  const radio = (await machineRadios()).find((r) =>
    pattern.test(machineRow(r)),
  );
  if (!radio) throw new Error(`no GPU machine matching ${pattern}`);
  await userEvent.click(radio);
}

describe("changing the machine of a stopped cloud /home RunPod VM", () => {
  it("offers machines in every region, and saves the region with the machine", async () => {
    const onSave = jest.fn(async () => {});
    render(
      <VmMachineTypeModal
        vm={vm({ temporary_home: true, cloud_home: true })}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );
    expect(
      screen.getByText("Any RunPod machine, in any region"),
    ).toBeInTheDocument();
    const rows = (await machineRadios()).map(machineRow);
    expect(rows.some((t) => /US-TX-3/.test(t))).toBe(true);
    expect(rows.some((t) => /EU-RO-1/.test(t))).toBe(true);
    // the same machine name in another region is a different choice
    await chooseMachine(/US-TX-3/);
    await userEvent.click(
      screen.getByRole("button", { name: "Change machine type" }),
    );
    expect(onSave).toHaveBeenCalledWith("l4-x1", "US-TX-3");
  });

  it("(control) a VM with temporary /home stays in its region", async () => {
    render(
      <VmMachineTypeModal
        vm={vm({ temporary_home: true })}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(screen.getByText("This VM remains in EU-RO-1")).toBeInTheDocument();
    const rows = (await machineRadios()).map(machineRow);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((t) => /EU-RO-1/.test(t))).toBe(true);
  });

  it("(control) without cloud /home on the site, a cloud /home VM stays too", () => {
    render(
      <VmMachineTypeModal
        vm={vm({ temporary_home: true, cloud_home: true })}
        catalog={catalog(false)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(screen.getByText("This VM remains in EU-RO-1")).toBeInTheDocument();
  });

  it("labels a current machine that is no longer offered, instead of a raw value", async () => {
    render(
      <VmMachineTypeModal
        vm={{
          ...vm({ temporary_home: true, cloud_home: true }),
          machine_type: "rtx-2000-ada-generation-x1",
        }}
        catalog={catalog(true)}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(
      screen.getAllByText(/EU-RO-1: rtx-2000-ada-generation-x1/).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/\t/)).toBeNull();
    // and it can't be "changed" to itself
    expect(
      screen.getByRole("button", { name: "Change machine type" }),
    ).toBeDisabled();
  });
});

// With cloud /home on more than one provider, such a VM can also move to
// another provider (owner decision, Dec 16 2026).
const hyperstackCatalog: any = {
  provider: "hyperstack",
  entries: [
    { kind: "regions", scope: "global", payload: [{ name: "CANADA-1" }] },
    {
      kind: "machines",
      scope: "global",
      payload: [
        {
          name: "n3-A100x1",
          region: "CANADA-1",
          cpu: 28,
          ram_gb: 120,
          disk_gb: 100,
          ephemeral_gb: 0,
          gpu_type: "A100-80G-PCIe",
          gpu_count: 1,
          stock: "25+",
          in_stock: true,
          customer_usd_per_hour: 1.76,
        },
      ],
    },
    {
      kind: "volume_price",
      scope: "global",
      payload: { customer_usd_per_gb_hour: 0.0001 },
    },
  ],
};

const twoProviderCatalog = (): ComputeCatalog => ({
  ...baseCatalog,
  providers: ["runpod" as any, "hyperstack" as any, ...baseCatalog.providers],
  provider_catalogs: {
    ...(baseCatalog.provider_catalogs ?? {}),
    runpod: hostCatalog,
    hyperstack: hyperstackCatalog,
  } as any,
  cloud_home_providers: ["runpod" as any, "hyperstack" as any],
});

describe("changing the provider of a stopped cloud /home VM", () => {
  it("lists every cloud /home provider's machines, each with its provider, and saves provider and region", async () => {
    const onSave = jest.fn(async () => {});
    render(
      <VmMachineTypeModal
        vm={vm({ temporary_home: true, cloud_home: true })}
        catalog={twoProviderCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );
    expect(
      screen.getByText("Any RunPod or Hyperstack machine, in any region"),
    ).toBeInTheDocument();
    // every provider's machines, each saying its provider and region
    const rows = (await machineRadios()).map(machineRow);
    expect(rows.some((t) => /RunPod/.test(t) && /EU-RO-1/.test(t))).toBe(true);
    expect(rows.some((t) => /RunPod/.test(t) && /US-TX-3/.test(t))).toBe(true);
    expect(
      rows.some(
        (t) => /Hyperstack/.test(t) && /CANADA-1/.test(t) && /A100/.test(t),
      ),
    ).toBe(true);
    await chooseMachine(/CANADA-1/);
    const change = screen.getByRole("button", { name: "Change machine type" });
    expect(change).toBeEnabled();
    await userEvent.click(change);
    expect(onSave).toHaveBeenCalledWith("n3-A100x1", "CANADA-1", "hyperstack");
  });

  it("another machine of the same provider is saved without a provider", async () => {
    const onSave = jest.fn(async () => {});
    render(
      <VmMachineTypeModal
        vm={vm({ temporary_home: true, cloud_home: true })}
        catalog={twoProviderCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );
    await chooseMachine(/US-TX-3/);
    await userEvent.click(
      screen.getByRole("button", { name: "Change machine type" }),
    );
    expect(onSave).toHaveBeenCalledWith("l4-x1", "US-TX-3");
    expect((onSave.mock.calls[0] as any[]).length).toBe(2);
  });

  it("(control) a VM without cloud /home stays with its provider and region", async () => {
    render(
      <VmMachineTypeModal
        vm={vm({ temporary_home: true })}
        catalog={twoProviderCatalog()}
        saving={false}
        onCancel={jest.fn()}
        onSave={jest.fn()}
      />,
    );
    expect(screen.getByText("This VM remains in EU-RO-1")).toBeInTheDocument();
    const rows = (await machineRadios()).map(machineRow);
    expect(rows.some((t) => /Hyperstack|A100|US-TX-3/.test(t))).toBe(false);
  });
});
