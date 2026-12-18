/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Hyperstack in the VM dialogs. The server's catalog (see
// server/compute/providers/hyperstack-catalog.ts) lists every offered
// flavor with its region, stock and customer price; a flavor fixes its
// boot disk, and /home lives on a network volume priced per GB.

import { Select, Typography } from "antd";
import type { HostCatalog } from "@cocalc/conat/hub/api/hosts";
import { stockCountAvailability } from "./options";
import type {
  HostFieldOption,
  ProviderPriceEstimate,
} from "@cocalc/frontend/hosts/providers/registry";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import { gpuMemoryGb } from "@cocalc/util/compute-vm-gpus";
import type {
  CapacityPickerProps,
  ComputeVmPlacement,
  ComputeVmProviderUi,
} from "./types";

const { Text } = Typography;
const capabilities = MANAGED_COMPUTE_PROVIDER_CAPABILITIES.hyperstack;
const HOURS_PER_MONTH = 730;

/** One offered machine, as the server's catalog describes it. */
export interface HyperstackCatalogMachine {
  name: string;
  region: string;
  cpu: number;
  ram_gb: number;
  disk_gb: number;
  ephemeral_gb?: number;
  gpu_type: string | null;
  gpu_count: number;
  stock: string;
  in_stock: boolean;
  customer_usd_per_hour: number;
}

export function hyperstackCatalogMachines(
  catalog?: HostCatalog,
): HyperstackCatalogMachine[] {
  const payload = catalog?.entries?.find(
    (e) => e.kind === "machines" && e.scope === "global",
  )?.payload;
  return Array.isArray(payload) ? (payload as HyperstackCatalogMachine[]) : [];
}

/** The customer price of a /home volume per GB-hour, if the catalog has it. */
export function hyperstackVolumeUsdPerGbHour(
  catalog?: HostCatalog,
): number | undefined {
  const payload = catalog?.entries?.find(
    (e) => e.kind === "volume_price" && e.scope === "global",
  )?.payload as { customer_usd_per_gb_hour?: unknown } | undefined;
  const rate = Number(payload?.customer_usd_per_gb_hour);
  return Number.isFinite(rate) && rate >= 0 ? rate : undefined;
}

function money(usd: number, digits = 2): string {
  return `$${usd.toFixed(digits)}`;
}

export function hyperstackStockLabel(m: HyperstackCatalogMachine): string {
  if (!m.in_stock || m.stock === "0") return "none in stock";
  return m.gpu_type ? `${m.stock} in stock` : "in stock";
}

export function hyperstackMachineLabel(m: HyperstackCatalogMachine): string {
  const gpu = m.gpu_count > 0 ? `${m.gpu_count}× ${m.gpu_type} · ` : "";
  return `${m.name} · ${gpu}${m.cpu} vCPU · ${m.ram_gb} GB RAM · ${m.disk_gb} GB boot disk · ${hyperstackStockLabel(m)} · ${money(m.customer_usd_per_hour)}/hour`;
}

/** "1× RTX-A6000 · 8 vCPU · 8 GB RAM · 100 GB boot disk · in stock" */
export function hyperstackMachineSpecs(m: HyperstackCatalogMachine): string {
  const gpu = m.gpu_count > 0 ? `${m.gpu_count}× ${m.gpu_type} · ` : "";
  return `${gpu}${m.cpu} vCPU · ${m.ram_gb} GB RAM · ${m.disk_gb} GB boot disk · ${hyperstackStockLabel(m)}`;
}

function machineOption(m: HyperstackCatalogMachine): HostFieldOption {
  return {
    value: m.name,
    label: hyperstackMachineLabel(m),
    mainLabel: m.name,
    subLabel: hyperstackMachineSpecs(m),
    priceLabel: `${money(m.customer_usd_per_hour)}/hour`,
    hourlyRate: m.customer_usd_per_hour,
    stateLabel: m.in_stock ? undefined : "none in stock",
    meta: { compatible: m.in_stock, machine: m },
  };
}

function machinesIn(
  catalog: HostCatalog | undefined,
  region?: string,
): HyperstackCatalogMachine[] {
  return hyperstackCatalogMachines(catalog).filter(
    (m) => !region || m.region === region,
  );
}

function findMachine(
  catalog: HostCatalog | undefined,
  region?: string,
  name?: string,
): HyperstackCatalogMachine | undefined {
  return machinesIn(catalog, region).find((m) => m.name === name);
}

function estimate(
  label: string,
  usdPerHour: number,
  key: "vm" | "disk",
  billingStates: ("running" | "stopped")[],
): ProviderPriceEstimate {
  const monthly = usdPerHour * HOURS_PER_MONTH;
  const item = {
    key,
    label,
    usd_per_hour: usdPerHour,
    billing_states: billingStates,
    usd_per_month: monthly,
    hourly_label: `${money(usdPerHour, 3)}/hour`,
    monthly_label: `${money(monthly)}/month`,
  };
  return {
    usd_per_hour: usdPerHour,
    usd_per_month: monthly,
    hourly_label: item.hourly_label,
    monthly_label: item.monthly_label,
    line_items: [item],
    notes: [],
  };
}

/** One list of the machines in stock now, each with its region. */
export function HyperstackCapacityPicker({
  catalog,
  selection,
  disabled,
  onSelect,
}: CapacityPickerProps) {
  const machines = hyperstackCatalogMachines(catalog);
  if (machines.length === 0) {
    return <Text type="secondary">No Hyperstack machines are offered.</Text>;
  }
  const value =
    selection.region && selection.machine_type
      ? `${selection.region}/${selection.machine_type}`
      : undefined;
  const option = (m: HyperstackCatalogMachine) => ({
    value: `${m.region}/${m.name}`,
    label: `${m.region}: ${hyperstackMachineLabel(m)}`,
    disabled: !m.in_stock,
    machine: m,
  });
  const byPrice = [...machines].sort(
    (a, b) =>
      Number(!a.in_stock) - Number(!b.in_stock) ||
      a.customer_usd_per_hour - b.customer_usd_per_hour,
  );
  const groups = [
    {
      label: "GPU machines",
      options: byPrice.filter((m) => m.gpu_count > 0).map(option),
    },
    {
      label: "CPU-only machines",
      options: byPrice.filter((m) => m.gpu_count === 0).map(option),
    },
  ].filter((group) => group.options.length > 0);
  return (
    <Select
      aria-label="Hyperstack machine"
      showSearch
      disabled={disabled}
      value={value}
      placeholder="Choose a machine"
      optionFilterProp="label"
      options={groups}
      optionRender={(entry: any) => {
        const m = entry.data?.machine as HyperstackCatalogMachine | undefined;
        if (!m) return entry.label;
        return (
          <div
            style={{
              alignItems: "center",
              display: "flex",
              gap: 16,
              justifyContent: "space-between",
            }}
          >
            <div
              style={{ display: "flex", flexDirection: "column", minWidth: 0 }}
            >
              <span>
                {m.name} <Text type="secondary">· {m.region}</Text>
              </span>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {hyperstackMachineSpecs(m)}
              </Text>
            </div>
            <span style={{ whiteSpace: "nowrap" }}>
              {money(m.customer_usd_per_hour)}/hour
            </span>
          </div>
        );
      }}
      onChange={(key: string) => {
        const m = machines.find((x) => `${x.region}/${x.name}` === key);
        if (!m) return;
        onSelect({
          region: m.region,
          machineType: m.name,
          gpuLabel: m.gpu_type ?? undefined,
          gpuCount: m.gpu_count,
        });
      }}
      style={{ width: "100%" }}
    />
  );
}

export const hyperstackComputeVmUi: ComputeVmProviderUi = {
  id: "hyperstack",
  capabilities,
  label: capabilities.label,
  placementPicker: "capacity-picker",
  CapacityPicker: HyperstackCapacityPicker,
  architectures: ["x86_64"],
  egressUsdPerGb: 0,
  // SSH-ready with /home restored: 3-5 min on a pilot (Dec 2026)
  expectedStartMs: 5 * 60_000,
  persistentVolumeLabel: "/home volume",

  regionOptions: (hostCatalog) =>
    Array.from(new Set(machinesIn(hostCatalog).map((m) => m.region))).map(
      (region) => ({ value: region, label: region }),
    ),

  zoneOptions: () => [],

  machineOptions: (hostCatalog, selection, opts) =>
    machinesIn(hostCatalog, selection.region)
      .filter((m) => opts?.includeUnpriced || m.in_stock)
      .map(machineOption),

  // A stopped VM has no instance: any machine in its region (the /home
  // volume is regional), whatever its GPUs (stoppedMachineChange).
  machineChangeOptions: (hostCatalog, selection) =>
    machinesIn(hostCatalog, selection.region)
      .filter((m) => m.in_stock)
      .map(machineOption),

  listPlacements: (hostCatalog): ComputeVmPlacement[] =>
    machinesIn(hostCatalog)
      .filter((m) => m.in_stock)
      .map((m) => ({
        key: `${m.region}/${m.name}`,
        label: `${m.region}: ${hyperstackMachineLabel(m)}`,
        region: m.region,
        machineType: m.name,
        gpuLabel: m.gpu_type ?? undefined,
        gpuCount: m.gpu_count,
        hourlyUsd: m.customer_usd_per_hour,
        gpuMemoryGb: m.gpu_type ? gpuMemoryGb(m.gpu_type) : undefined,
        cpu: m.cpu,
        ramGb: m.ram_gb,
        availability: stockCountAvailability(m.stock),
      })),

  machineGpu: () => undefined,

  // the flavor fixes its boot disk (capabilities.bootDiskFixedByMachine)
  minimumBootDiskGb: (hostCatalog, selection) =>
    findMachine(hostCatalog, selection.region, selection.machine_type)
      ?.disk_gb ?? capabilities.defaultBootDiskGb,

  machinePatch: (hostCatalog, selection, machineType) => {
    const m = findMachine(hostCatalog, selection.region, machineType);
    return {
      machine_type: machineType,
      gpu_type: m?.gpu_type ?? undefined,
      gpu_count: m?.gpu_count ?? 0,
      boot_disk_gb: m?.disk_gb ?? capabilities.defaultBootDiskGb,
      pricing_model: "on_demand",
    };
  },

  machinePriceEstimate: (hostCatalog, selection) => {
    const m = findMachine(
      hostCatalog,
      selection.region,
      selection.machine_type,
    );
    return m
      ? estimate(
          "Server (machine, boot disk and public IP)",
          m.customer_usd_per_hour,
          "vm",
          ["running"],
        )
      : undefined;
  },

  persistentDiskPriceEstimate: (hostCatalog, selection) => {
    const rate = hyperstackVolumeUsdPerGbHour(hostCatalog);
    const size = Number(selection.disk_gb);
    if (rate == null || !Number.isFinite(size) || size <= 0) return undefined;
    return estimate(`/home volume (${size} GB)`, rate * size, "disk", [
      "running",
      "stopped",
    ]);
  },

  // The cheapest CPU machine in stock, else the first machine in stock.
  defaultPlacement: ({ catalog, hostCatalog }) => {
    const machines = machinesIn(hostCatalog).filter((m) => m.in_stock);
    const chosen =
      [...machines]
        .filter((m) => m.gpu_count === 0)
        .sort((a, b) => a.customer_usd_per_hour - b.customer_usd_per_hour)[0] ??
      machines[0];
    return {
      architecture: "x86_64",
      region: chosen?.region ?? catalog.defaults.region,
      zone: undefined,
      machine_type: chosen?.name ?? catalog.defaults.machine_type,
      gpu_type: chosen?.gpu_type ?? undefined,
      gpu_count: chosen?.gpu_count ?? 0,
      pricing_model: "on_demand",
      boot_disk_gb: chosen?.disk_gb ?? capabilities.defaultBootDiskGb,
    };
  },
};
