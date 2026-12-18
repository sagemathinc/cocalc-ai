/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// RunPod in the VM dialogs. The server's catalog (see
// server/compute/providers/runpod-catalog.ts) lists every offered machine (a
// Secure Cloud pod with 1-8 GPUs of a type, or a CPU pod) with its data
// center, RunPod's availability there and the customer price. A pod's disk is
// scratch (deleted on every stop); /home lives on a network volume in the
// data center, priced per GB.

import { Select, Typography } from "antd";
import type { HostCatalog } from "@cocalc/conat/hub/api/hosts";
import { stockLevelAvailability } from "./options";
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
const capabilities = MANAGED_COMPUTE_PROVIDER_CAPABILITIES.runpod;
const HOURS_PER_MONTH = 730;

/** One offered machine, as the server's catalog describes it. */
export interface RunpodCatalogMachine {
  name: string;
  region: string;
  cpu: number;
  ram_gb: number;
  /** the container disk (scratch, deleted on every stop) */
  disk_gb: number;
  gpu_type: string | null;
  /** VRAM per GPU in GB */
  gpu_memory_gb?: number;
  gpu_count: number;
  stock: string;
  in_stock: boolean;
  customer_usd_per_hour: number;
}

export function runpodCatalogMachines(
  catalog?: HostCatalog,
): RunpodCatalogMachine[] {
  const payload = catalog?.entries?.find(
    (e) => e.kind === "machines" && e.scope === "global",
  )?.payload;
  return Array.isArray(payload) ? (payload as RunpodCatalogMachine[]) : [];
}

/** The customer price of a /home volume per GB-hour, if the catalog has it. */
export function runpodVolumeUsdPerGbHour(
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

/** RunPod reports availability as a level, not a count. */
export function runpodStockLabel(m: RunpodCatalogMachine): string {
  if (!m.in_stock || m.stock === "NONE") return "none available";
  const level = `${m.stock}`.toLowerCase();
  return level === "high" || level === "medium" || level === "low"
    ? `${level} availability`
    : "available";
}

/** "1× NVIDIA RTX A4000 (16 GB)" or "8 vCPU" */
export function runpodMachineTitle(m: RunpodCatalogMachine): string {
  if (m.gpu_count > 0) {
    const vram = m.gpu_memory_gb ? ` (${m.gpu_memory_gb} GB)` : "";
    return `${m.gpu_count}× ${m.gpu_type}${vram}`;
  }
  return `${m.cpu} vCPU (CPU only)`;
}

export function runpodMachineLabel(m: RunpodCatalogMachine): string {
  return `${runpodMachineTitle(m)} · ${runpodMachineSpecs(m)} · ${money(m.customer_usd_per_hour)}/hour`;
}

/** "8 vCPU · 31 GB RAM · 40 GB scratch disk · low availability" */
export function runpodMachineSpecs(m: RunpodCatalogMachine): string {
  return `${m.cpu} vCPU · ${m.ram_gb} GB RAM · ${m.disk_gb} GB scratch disk · ${runpodStockLabel(m)}`;
}

function machineOption(m: RunpodCatalogMachine): HostFieldOption {
  return {
    value: m.name,
    label: runpodMachineLabel(m),
    mainLabel: runpodMachineTitle(m),
    subLabel: runpodMachineSpecs(m),
    priceLabel: `${money(m.customer_usd_per_hour)}/hour`,
    hourlyRate: m.customer_usd_per_hour,
    stateLabel: m.in_stock ? undefined : "none available",
    meta: { compatible: m.in_stock, machine: m },
  };
}

function machinesIn(
  catalog: HostCatalog | undefined,
  region?: string,
): RunpodCatalogMachine[] {
  return runpodCatalogMachines(catalog).filter(
    (m) => !region || m.region === region,
  );
}

function findMachine(
  catalog: HostCatalog | undefined,
  region?: string,
  name?: string,
): RunpodCatalogMachine | undefined {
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
export function RunpodCapacityPicker({
  catalog,
  selection,
  disabled,
  onSelect,
}: CapacityPickerProps) {
  const machines = runpodCatalogMachines(catalog);
  if (machines.length === 0) {
    return <Text type="secondary">No RunPod machines are offered.</Text>;
  }
  const value =
    selection.region && selection.machine_type
      ? `${selection.region}/${selection.machine_type}`
      : undefined;
  const option = (m: RunpodCatalogMachine) => ({
    value: `${m.region}/${m.name}`,
    label: `${m.region}: ${runpodMachineLabel(m)}`,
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
      aria-label="RunPod machine"
      showSearch
      disabled={disabled}
      value={value}
      placeholder="Choose a machine"
      optionFilterProp="label"
      options={groups}
      optionRender={(entry: any) => {
        const m = entry.data?.machine as RunpodCatalogMachine | undefined;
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
                {runpodMachineTitle(m)}{" "}
                <Text type="secondary">· {m.region}</Text>
              </span>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {runpodMachineSpecs(m)}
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

export const runpodComputeVmUi: ComputeVmProviderUi = {
  id: "runpod",
  capabilities,
  label: capabilities.label,
  placementPicker: "capacity-picker",
  CapacityPicker: RunpodCapacityPicker,
  architectures: ["x86_64"],
  egressUsdPerGb: 0,
  // a pod runs within seconds of its create, but SSH-ready (with sb-cloud
  // installed and /home restored) took 2-3 min on a pilot (Dec 2026)
  expectedStartMs: 3 * 60_000,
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

  // A stopped VM has no pod: any machine in its data center (the /home
  // volume is there), whatever its GPUs (stoppedMachineChange).
  machineChangeOptions: (hostCatalog, selection) =>
    machinesIn(hostCatalog, selection.region)
      .filter((m) => m.in_stock)
      .map(machineOption),

  listPlacements: (hostCatalog): ComputeVmPlacement[] =>
    machinesIn(hostCatalog)
      .filter((m) => m.in_stock)
      .map((m) => ({
        key: `${m.region}/${m.name}`,
        label: `${m.region}: ${runpodMachineLabel(m)}`,
        region: m.region,
        machineType: m.name,
        gpuLabel: m.gpu_type ?? undefined,
        gpuCount: m.gpu_count,
        hourlyUsd: m.customer_usd_per_hour,
        gpuMemoryGb: m.gpu_type
          ? (m.gpu_memory_gb ?? gpuMemoryGb(m.gpu_type))
          : undefined,
        cpu: m.cpu,
        ramGb: m.ram_gb,
        availability: stockLevelAvailability(m.stock),
      })),

  machineGpu: () => undefined,

  // the container disk the server gives every pod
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
          "Pod (GPUs or vCPUs, and scratch disk)",
          m.customer_usd_per_hour,
          "vm",
          ["running"],
        )
      : undefined;
  },

  persistentDiskPriceEstimate: (hostCatalog, selection) => {
    const rate = runpodVolumeUsdPerGbHour(hostCatalog);
    const size = Number(selection.disk_gb);
    if (rate == null || !Number.isFinite(size) || size <= 0) return undefined;
    return estimate(`/home volume (${size} GB)`, rate * size, "disk", [
      "running",
      "stopped",
    ]);
  },

  // The cheapest single GPU available, else the first machine available:
  // RunPod is mostly for GPUs.
  defaultPlacement: ({ catalog, hostCatalog }) => {
    const machines = machinesIn(hostCatalog).filter((m) => m.in_stock);
    const chosen =
      [...machines]
        .filter((m) => m.gpu_count === 1)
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
