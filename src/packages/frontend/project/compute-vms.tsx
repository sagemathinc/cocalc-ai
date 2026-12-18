/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Descriptions,
  Divider,
  Dropdown,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Popover,
  Popconfirm,
  Radio,
  Switch,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { GpuOfferPicker, VmKindChooser } from "./compute-vm-gpu-offer-picker";
import {
  filterGpuOffers,
  gpuOffers,
  type GpuOffer,
} from "./compute-vm-gpu-offers";
import type { ReactNode } from "react";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import { useComputeVmCatalog } from "./use-compute-vm-catalog";

import type {
  ComputeAgentGrant,
  ComputeCatalog,
  ComputeVolume,
  ComputeVm,
  ComputeVmProjectAccess,
  ComputeVmSshKey,
  ManagedComputeProviderId,
} from "@cocalc/conat/hub/api/compute";
import { useRedux, useTypedRedux } from "@cocalc/frontend/app-framework";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import {
  CopyToClipBoard,
  Icon,
  TimeAgo,
  Tooltip,
} from "@cocalc/frontend/components";
import { openAppDocs, openProjectDocs } from "@cocalc/frontend/docs/navigation";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { mapCountryRegionToR2Region } from "@cocalc/util/consts";
import { CloudHomeRegionField } from "./compute-vm-cloud-home-region";
import { COCALC_CLI_DOWNLOAD_URL } from "@cocalc/util/consts/ui";
import { siteCliInstallCommand } from "@cocalc/frontend/components/install-cocalc-cli";
import { uuid } from "@cocalc/util/misc";
import {
  HostOptionsSelect,
  sortMachineTypeOptions,
} from "../hosts/components/host-options-select";
import { HostPriceBreakdown } from "../hosts/components/host-price-breakdown";
import { useHostPricingSettings } from "../hosts/hooks/use-host-pricing-settings";
import {
  getProviderDescriptor,
  getProviderPriceEstimate,
  type HostFieldOption,
  type ProviderPriceEstimate,
  type ProviderSelection,
} from "../hosts/providers/registry";
import {
  CLOUD_HOME_BOOT_DISK_NOTE,
  compatibleOptions,
  effectiveVolumeSizeGb,
  defaultComputeVmLocation,
  defaultComputeVmProvider,
  egressPriceLabel,
  findComputeVmProviderUi,
  getComputeVmProviderUi,
  normalizedVolumeSizeGb,
  regionFromZone,
  volumeIncrementNote,
  volumeResizeNote,
  stopKeepsHomeOnlyNote,
  vmHasCloudHome,
  vmHasTemporaryHome,
  volumeSizeInput,
  volumeSizeProblem,
  UNKNOWN_PROVIDER_ACTION_REASON,
  computeVmProviderLabel,
  hostProviderForVm,
} from "./compute-vm-providers";
import {
  CLOUD_HOME_DEFAULT_BOOT_DISK_GB,
  findEffectiveVmCapabilities,
  findManagedComputeProviderCapabilities,
} from "@cocalc/util/compute-vm-providers";
import {
  markRecommendedRegionOption,
  sortRegionOptionsByPreference,
} from "../hosts/utils/region-ranking";
import { normalizeSpotRecoveryPolicy } from "../hosts/utils/spot-recovery-policy";
import {
  vmCreateCli,
  vmCreateCliProblem,
  volumeCreateCli,
  volumeCreateCliProblem,
  type VmCreateCliValues,
  type VolumeCreateCliValues,
} from "./compute-vms-cli";
import {
  createVmWithHomeVolume,
  grantAdditionalVmProjectAccess,
  prepareCourseFundedVmValues,
  prepareConnectedProjectSshKeys,
  vmCreationAttempt,
  type VmCreationAttempt,
} from "./compute-vm-create-workflow";
import {
  ConnectedProjectsSelect,
  defaultCourseConnectedProjectIds,
  resolveCourseConnectedProjectIds,
  vmConnectedProjects,
  type VmConnectedProject,
} from "./compute-vm-connected-projects";
import VolumeFundingStatus, {
  VolumeRetentionNotice,
  VolumeFundingDetailsButton,
} from "./compute-volume-funding-status";
import {
  volumeCourseSource,
  volumeFundingLabel,
  volumeFundingUnavailable,
  volumeResizeFunding,
} from "./compute-volume-funding";
import {
  requireSponsoredHomeVolumes,
  SPONSORED_VOLUME_UNSUPPORTED,
} from "@cocalc/util/compute-volume-funding";
import { egressRateLabel, providerEgressIsFree } from "./compute-vms-egress";
import {
  noteVmStartRequested,
  vmStartRequestedAt,
  vmStartupExpectation,
} from "./compute-vms-startup";
import {
  ensureProjectDeployPublicKey,
  readProjectDeployPublicKey,
} from "./settings/project-to-project-ssh-service";
import { ensureProjectCourseInfo } from "./use-project-course";
import { getHostsPageHref, openHostsPage } from "../hosts/navigation";
import { SelectProject } from "@cocalc/frontend/projects/select-project";
import { ProjectTitle } from "@cocalc/frontend/projects/project-title";
import { DownOutlined, ExclamationCircleOutlined } from "@ant-design/icons";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { VM_PREVIEW_CATALOG } from "./compute-vms-preview";
import { ignoreValidationErrors } from "@cocalc/frontend/misc/ignore-validation-errors";

const { Paragraph, Text, Title } = Typography;
const COPYABLE_PROPS = {
  inputWidth: "100%",
  inputStyle: { minWidth: 0 },
  outerStyle: { width: "100%" },
  style: { marginTop: 6, width: "100%" },
} as const;
const VM_REFRESH_BASE_MS = 12_000;
const VM_REFRESH_JITTER_MS = 6_000;
const VM_CATALOG_REFRESH_MS = 60_000;

function hasProjectVmAvailabilityScope(grant: ComputeAgentGrant): boolean {
  return (
    grant.metadata?.approved_scope?.kind === "project-vm-availability" &&
    grant.metadata?.approved_scope?.existing_resources_only === true
  );
}

function documentIsVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}

function volumeSizeRules(provider: ManagedComputeProviderId) {
  return [
    { required: true },
    {
      validator: async (_: unknown, value: unknown) => {
        if (value == null || value === "") return;
        const problem = volumeSizeProblem(provider, Number(value));
        if (problem) throw new Error(problem);
      },
    },
  ];
}

import VmStopAfter from "./compute-vm-stop-after";
import ComputeFundingSelect from "./compute-funding-select";
import VmFundingStatus from "./compute-vm-funding-status";
import VolumeDeleteConfirm from "./compute-volume-delete-confirm";
import VmPowerControls from "./compute-vm-power-controls";
import VmShutdownButton from "./compute-vm-shutdown-button";
import ComputeVmDeleteDialog, {
  type CloudHomeOnDelete,
} from "./compute-vm-delete-dialog";
import KeptCloudHomes from "./compute-vm-kept-homes";
import CloudHomeSaveStatus, {
  canSaveCloudHomeNow,
} from "./compute-vm-cloud-home-status";
import FundingHelp from "./compute-funding-help";
import VmPersonalFunding from "./compute-vm-personal-funding";
import CourseCreditSummary from "./course-credit-summary";
import { CourseVmTemplateSelect } from "./course-vm-template-select";
import type { CourseFundingSourceSummary } from "@cocalc/conat/hub/api/compute-funding";

export interface VmDraft extends VmCreateCliValues {
  use_project_ssh_key: boolean;
  connected_project_ids?: string[];
}

type VolumeDraft = VolumeCreateCliValues;

interface TtlDraft {
  action: "set" | "extend" | "clear";
  minutes: number;
}

interface VolumeResizeDraft {
  size_gb: number;
}

function shortProjectId(projectId: string): string {
  return projectId.slice(0, 8);
}

function hourlyPrice(vm: ComputeVm): string {
  const price =
    vm.effective_pricing_model === "spot"
      ? vm.spot_hourly_price
      : vm.on_demand_hourly_price;
  return `$${Number(price).toFixed(3)}/h`;
}

function projectAccessLabel(count: number): string {
  return count === 0
    ? "No project SSH access"
    : `SSH from ${count} project${count === 1 ? "" : "s"}`;
}

/** "Attached to hs2", or for a VM whose stop deleted its server, "Kept for
 * hs2 (stopped)". */
export function volumeAttachmentLabel(
  state: string | null | undefined,
  vmName?: string,
): string {
  if (!vmName) return state === "detached" || !state ? "Not attached" : state;
  if (state === "attached") return `Attached to ${vmName}`;
  if (state === "reserved") return `Kept for ${vmName} (stopped)`;
  return `${state} · ${vmName}`;
}

/** Machines in the VM's region that are in stock now, other than its own:
 * the same GPU first, then (for a GPU VM) other GPUs, then the cheapest. */
export function capacityAlternatives(
  vm: ComputeVm,
  catalog: ComputeCatalog | undefined,
  limit = 3,
): HostFieldOption[] {
  const providerUi = findComputeVmProviderUi(vm.provider);
  if (!providerUi || !catalog) return [];
  const selection: ProviderSelection = {
    operating_system: vm.operating_system,
    architecture: vm.architecture,
    region: vm.region,
    zone: vm.zone ?? undefined,
    machine_type: vm.machine_type,
    gpu_type: vm.gpu_type ?? undefined,
    pricing_model: vm.desired_pricing_model,
  };
  const sameGpu = (option: HostFieldOption) =>
    (option.meta as any)?.machine?.gpu_type === (vm.gpu_type ?? null);
  const hasGpu = (option: HostFieldOption) =>
    !!(option.meta as any)?.machine?.gpu_type;
  return providerUi
    .machineChangeOptions(providerCatalog(catalog, vm.provider), selection, vm)
    .filter(
      (option) =>
        option.value !== vm.machine_type &&
        !option.disabled &&
        (option.meta as any)?.compatible !== false,
    )
    .sort(
      (a, b) =>
        Number(sameGpu(b)) - Number(sameGpu(a)) ||
        (vm.gpu_type ? Number(hasGpu(b)) - Number(hasGpu(a)) : 0) ||
        (a.hourlyRate ?? Infinity) - (b.hourlyRate ?? Infinity),
    )
    .slice(0, limit);
}

/** One-click ways out of "no capacity": switch to a machine in stock and
 * start it. */
export function CapacityAlternatives({
  vm,
  catalog,
  onSwitch,
}: {
  vm: ComputeVm;
  catalog?: ComputeCatalog;
  onSwitch: (vm: ComputeVm, machineType: string) => void;
}) {
  const alternatives = capacityAlternatives(vm, catalog);
  if (!alternatives.length) {
    return (
      <Text>
        No other machine in {vm.region} is in stock right now. Try again later.
      </Text>
    );
  }
  return (
    <Space direction="vertical" size={4}>
      <Text strong>In stock now in {vm.region}:</Text>
      {alternatives.map((option) => {
        // a GPU VM's user should not switch to a CPU machine unawares
        const noGpu = !!vm.gpu_type && !(option.meta as any)?.machine?.gpu_type;
        const details = [noGpu ? "no GPU" : undefined, option.priceLabel]
          .filter(Boolean)
          .join(", ");
        return (
          <Button
            key={option.value}
            size="small"
            onClick={() => onSwitch(vm, option.value)}
            style={{ height: "auto", textAlign: "left", whiteSpace: "normal" }}
          >
            Switch to {option.mainLabel ?? option.value}
            {details ? ` (${details})` : ""} and start
          </Button>
        );
      })}
    </Space>
  );
}

/** A heading that groups the create dialog's fields. */
function VmFormSection({ title, first }: { title: string; first?: boolean }) {
  return (
    <Title
      level={5}
      style={{
        marginTop: first ? 0 : 8,
        marginBottom: 12,
        paddingTop: first ? 0 : 12,
        borderTop: first ? undefined : `1px solid ${UI_COLORS.border}`,
      }}
    >
      {title}
    </Title>
  );
}

/** "1× RTX-A6000 · 8 vCPU · 8 GB RAM" */
function vmHardwareSummary(
  vm: Pick<ComputeVm, "gpu_type" | "gpu_count" | "cpu" | "ram_gb">,
): string {
  const gpu =
    vm.gpu_type && Number(vm.gpu_count) > 0
      ? `${vm.gpu_count}× ${vm.gpu_type} · `
      : "";
  return `${gpu}${vm.cpu} vCPU · ${vm.ram_gb} GB RAM`;
}

function pricingLabel(value: string): string {
  return value === "spot" ? "Spot" : "Standard";
}

function vmDisplayState(vm: ComputeVm): string {
  const providerState = vm.provider_state;
  if (vm.state === "failed") return "failed";
  // a start in progress: the provider may still report the old instance
  if (
    vm.desired_state === "running" &&
    ["requested", "provisioning", "starting"].includes(vm.state)
  ) {
    return vm.state === "requested" ? "starting" : vm.state;
  }
  // a stopped VM whose stop deletes the server has nothing left to observe
  if (vm.state === "stopped" && vm.desired_state === "stopped") {
    return "stopped";
  }
  if (
    providerState === "missing" &&
    ["requested", "provisioning", "starting", "recovering"].includes(vm.state)
  ) {
    return vm.state;
  }
  if (providerState === "running") {
    return vm.state === "ready" ? "running" : vm.state;
  }
  return providerState ?? vm.state;
}

const VM_MONTHLY_HOURS = 730;
const CLOUD_HOME_TAG_TIP =
  "/home is in cloud storage: restored at every start, saved every 15 minutes and before every stop.";

function formatVmPrice(value: number, suffix: "hr" | "mo"): string {
  return `$${value.toFixed(2)}/${suffix}`;
}

function storedPriceEstimate(
  rate: any,
  notes: string[],
): ProviderPriceEstimate | undefined {
  const snapshot = rate?.pricing_snapshot;
  if (!Array.isArray(snapshot?.components)) return undefined;
  const line_items = snapshot.components
    .map((component: any) => {
      const usdPerHour = Number(component.hourly_cost_usd);
      if (!Number.isFinite(usdPerHour)) return undefined;
      return {
        key: component.key,
        label: component.label,
        billing_states: component.billing_states ?? ["running"],
        usd_per_hour: usdPerHour,
        usd_per_month: usdPerHour * VM_MONTHLY_HOURS,
        hourly_label: formatVmPrice(usdPerHour, "hr"),
        monthly_label: formatVmPrice(usdPerHour * VM_MONTHLY_HOURS, "mo"),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item != null);
  const usd_per_hour = Number(snapshot.hourly_cost_usd ?? rate.hourly_cost_usd);
  if (!Number.isFinite(usd_per_hour)) return undefined;
  return {
    usd_per_hour,
    usd_per_month: usd_per_hour * VM_MONTHLY_HOURS,
    hourly_label: formatVmPrice(usd_per_hour, "hr"),
    monthly_label: formatVmPrice(usd_per_hour * VM_MONTHLY_HOURS, "mo"),
    line_items,
    notes,
  };
}

function vmStoredRunningPriceEstimate(
  vm: ComputeVm,
  pricingModel: "spot" | "on_demand",
): ProviderPriceEstimate | undefined {
  return storedPriceEstimate(
    vm.metadata?.billing?.running_rates?.[pricingModel],
    [
      ...(vm.operating_system === "windows"
        ? [
            "The Windows Server license is charged only while this VM is running. It does not accrue while the VM is stopped.",
          ]
        : []),
      vmHasTemporaryHome(vm)
        ? "Stopping deletes the server and its temporary /home; a stopped VM costs nothing."
        : vmHasCloudHome(vm)
          ? "Stopping saves /home to cloud storage, then deletes the server; a stopped VM costs nothing as a VM."
          : findEffectiveVmCapabilities(vm)?.stoppedVmKeepsBootDisk === false
            ? "Stopping deletes the server and its boot disk; only the /home volume costs money while the VM is stopped."
            : "The persistent boot disk continues to cost money while the VM is stopped.",
    ],
  );
}

/** The VM's provider offers Spot pricing at all (Hyperstack does not). */
function vmOffersSpot(vm: Pick<ComputeVm, "provider">): boolean {
  return (
    findManagedComputeProviderCapabilities(vm.provider)?.supportsSpot !== false
  );
}

function vmStoredPriceEstimate(
  vm: ComputeVm,
): ProviderPriceEstimate | undefined {
  return vmStoredRunningPriceEstimate(vm, vm.effective_pricing_model);
}

function vmStoredStoppedPriceEstimate(
  vm: ComputeVm,
  homeVolume?: ComputeVolume,
): ProviderPriceEstimate | undefined {
  // A VM whose stop deletes the boot disk (its provider's do, or it has a
  // cloud /home) is billed when stopped only for its /home volume (billed as
  // a volume, so not in the VM's own rate).
  if (findEffectiveVmCapabilities(vm)?.stoppedVmKeepsBootDisk === false) {
    return storedPriceEstimate(homeVolume?.metadata?.billing?.rate, [
      vmHasTemporaryHome(vm)
        ? "A stopped VM keeps nothing: the server and its temporary /home are deleted."
        : vmHasCloudHome(vm)
          ? "A stopped VM keeps only its /home, saved in cloud storage; the server is deleted."
          : "A stopped VM keeps only its /home volume; the server and its boot disk are deleted.",
    ]);
  }
  return storedPriceEstimate(vm.metadata?.billing?.stopped_rate, [
    "Stopped VMs retain their persistent boot disk. Compute and Windows Server licensing do not accrue while stopped.",
  ]);
}

/** Two price estimates added together, e.g. a server and its /home volume. */
function combinedPriceEstimate(
  a: ProviderPriceEstimate,
  b?: ProviderPriceEstimate,
): ProviderPriceEstimate {
  if (!b) return a;
  const usd = a.usd_per_hour + b.usd_per_hour;
  return {
    usd_per_hour: usd,
    usd_per_month: usd * VM_MONTHLY_HOURS,
    hourly_label: formatVmPrice(usd, "hr"),
    monthly_label: formatVmPrice(usd * VM_MONTHLY_HOURS, "mo"),
    line_items: [...a.line_items, ...b.line_items],
    notes: [...a.notes, ...b.notes],
  };
}

/** "Use the CLI": a small button that reveals how to install the CoCalc
 * CLI (an always-open alert looked like an error). */
export function CliInstallHint() {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div style={{ marginTop: 16 }}>
      <Button
        type="link"
        size="small"
        icon={<Icon name="terminal" />}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        style={{ paddingLeft: 0 }}
      >
        Use the CLI
      </Button>
      {open && (
        <div id={id} style={{ marginTop: 4 }}>
          <Text type="secondary">
            <a href={COCALC_CLI_DOWNLOAD_URL}>Install the CoCalc CLI</a> to
            manage VMs from a terminal:
          </Text>
          <CopyToClipBoard
            value={siteCliInstallCommand()}
            {...COPYABLE_PROPS}
          />
        </div>
      )}
    </div>
  );
}

/** A VM error's first sentence in plain words, at most `max` characters:
 * no "Error:" prefixes, and "could not start after 3 attempts: Error: …"
 * as "Could not start: …". */
export function plainErrorSentence(error: string, max = 110): string {
  let text = `${error ?? ""}`.split("\n")[0].trim();
  text = text.replace(
    /^could not start after \d+ attempts:\s*/i,
    "Could not start: ",
  );
  text = text.replace(/(^|: )(?:[A-Za-z]*Error:\s*)+/g, "$1").trim();
  if (text.length > max) {
    const cut = text.slice(0, max);
    const space = cut.lastIndexOf(" ");
    text = `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,:;.]+$/, "")}…`;
  }
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

export function providerErrorSummary(error: string): string {
  // "no capacity in Hyperstack NORWAY-1 for n3-RTX-A4000x1 right now ..."
  const capacity = /no capacity in (.+?) for (\S+?) right now/i.exec(error);
  if (capacity) return `No capacity in ${capacity[1]} for ${capacity[2]}`;
  if (/ZONE_RESOURCE_POOL_EXHAUSTED|not enough resources/i.test(error)) {
    return "Capacity unavailable in this zone";
  }
  if (/no capacity|out of stock|not in stock|none in stock/i.test(error)) {
    return "No capacity for this machine";
  }
  if (/QUOTA/i.test(error)) return "Provider quota exhausted";
  if (/compatibility_blocked|compatible flavor/i.test(error)) {
    return "System image not available for this machine";
  }
  if (/SSH readiness timed out/i.test(error)) return "Did not finish starting";
  if (/is not offered in|not available in (this|the) region/i.test(error)) {
    return "This machine isn't offered in this region now";
  }
  // the reason itself, not a generic "failed" (the full text is one click
  // away)
  return plainErrorSentence(error) || "Provider operation failed";
}

/** The VM's stop deletes the server, keeping only /home. */
function stopDeletesServer(
  vm: Pick<ComputeVm, "provider" | "home_volume_id" | "metadata">,
): boolean {
  return findEffectiveVmCapabilities(vm)?.stoppedVmKeepsBootDisk === false;
}

export function vmSpotRecoverySummary(vm: ComputeVm): string | undefined {
  if (vm.desired_pricing_model !== "spot") return;
  if (vm.effective_pricing_model === "on_demand") {
    return "Using Standard fallback while Spot is unavailable";
  }
  const phase = vm.spot_recovery_state?.phase;
  const attempt = Number(vm.spot_recovery_state?.attempt ?? 0);
  const policy = normalizeSpotRecoveryPolicy(vm.spot_recovery_policy);
  const maximum = policy?.max_restore_attempts_before_fallback ?? 2;
  if (phase === "retrying_spot" || vm.state === "recovering") {
    const count = attempt > 0 ? ` (${attempt}/${maximum})` : "";
    return vm.allow_on_demand_fallback
      ? `Waiting for Spot capacity${count}; Standard fallback is automatic`
      : `Waiting for Spot capacity${count}`;
  }
  if (
    vm.state === "requested" ||
    vm.state === "provisioning" ||
    vm.state === "starting"
  ) {
    return vm.allow_on_demand_fallback
      ? `Requesting Spot capacity; Standard fallback after ${maximum} failed checks`
      : "Requesting Spot capacity; availability is not guaranteed";
  }
}

function providerCatalog(
  catalog: ComputeCatalog,
  provider: ManagedComputeProviderId,
) {
  return catalog.provider_catalogs[provider];
}

function formatMaximumSpend(usd: number): string {
  return usd.toLocaleString(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function sshKeyOptions(sshKeys: any) {
  const raw = sshKeys?.toJS?.() ?? sshKeys ?? {};
  return Object.entries(raw)
    .map(([fingerprint, value]: [string, any]) => ({
      label: value?.title || fingerprint,
      value: `${value?.value ?? ""}`.trim(),
    }))
    .filter(({ value }) => value);
}

function similarName(name: string, rows: ComputeVm[]): string {
  const names = new Set(rows.map((vm) => vm.name));
  const stem = `${name.slice(0, 26)}-copy`;
  if (!names.has(stem)) return stem;
  for (let index = 2; index < 100; index++) {
    const candidate = `${name.slice(0, 28 - `${index}`.length)}-${index}`;
    if (!names.has(candidate)) return candidate;
  }
  return `vm-${Date.now()}`.slice(0, 32);
}

function availableName(stem: string, names: Iterable<string>): string {
  const used = new Set(names);
  const base = stem.replace(/-+$/, "").slice(0, 32) || "compute-vm";
  if (!used.has(base)) return base;
  for (let index = 1; index < 10_000; index++) {
    const suffix = "-" + index;
    const candidate = base.slice(0, 32 - suffix.length) + suffix;
    if (!used.has(candidate)) return candidate;
  }
  return ("vm-" + Date.now()).slice(0, 32);
}

function originalTtlMinutes(vm: ComputeVm): number | null {
  if (!vm.expires_at) return null;
  return Math.max(
    5,
    Math.round(
      (new Date(vm.expires_at).valueOf() - new Date(vm.created_at).valueOf()) /
        60_000,
    ),
  );
}

export function VmCreateModal({
  open,
  project_id,
  catalog: baseCatalog,
  creationUnavailable,
  catalogLoading = false,
  onRetryCatalog,
  volumes,
  initial,
  projectSshPublicKey,
  connectedProjects = [],
  sshKeys,
  saving,
  error,
  preferredR2Region,
  onGenerateProjectSshKey,
  onCancel,
  onCreate,
  mode = "create",
  intro,
}: {
  open: boolean;
  project_id?: string;
  catalog: ComputeCatalog;
  creationUnavailable?: string;
  catalogLoading?: boolean;
  onRetryCatalog?: () => void;
  volumes: ComputeVolume[];
  initial: VmDraft;
  projectSshPublicKey: string | null;
  connectedProjects?: VmConnectedProject[];
  sshKeys: Array<{ label: string; value: string }>;
  saving: boolean;
  error?: string;
  preferredR2Region?: ReturnType<typeof mapCountryRegionToR2Region>;
  onGenerateProjectSshKey?: () => Promise<string | undefined>;
  onCancel: () => void;
  onCreate: (values: VmDraft) => Promise<void>;
  mode?: "create" | "recommendation";
  intro?: ReactNode;
}) {
  const recommendationMode = mode === "recommendation";
  const [form] = Form.useForm<VmDraft>();
  const [recommendationCatalog, setRecommendationCatalog] =
    useState<ComputeCatalog>();
  const [recommendationPending, setRecommendationPending] = useState(false);
  const [recommendationEditVersion, setRecommendationEditVersion] = useState(0);
  const [recommendedSource, setRecommendedSource] =
    useState<CourseFundingSourceSummary>();
  const catalog = recommendationCatalog ?? baseCatalog;
  useEffect(() => setRecommendationCatalog(undefined), [baseCatalog, open]);
  const [fundingUnavailable, setFundingUnavailable] = useState(false);
  const [draft, setDraft] = useState<Partial<VmDraft>>(initial);
  const [sortRegionsByPrice, setSortRegionsByPrice] = useState(false);
  const [usePersistentHomeVolume, setUsePersistentHomeVolume] = useState(false);
  // the user turned off the /home volume a provider recommends (a temporary
  // /home): the default must not switch it back on
  const [temporaryHomeChosen, setTemporaryHomeChosen] = useState(false);
  // the user chose to keep /home on the boot disk (a provider whose stopped
  // VMs keep it) over cloud storage: the default must not switch it back
  const [bootDiskHomeChosen, setBootDiskHomeChosen] = useState(false);
  const [confirmedDraft, setConfirmedDraft] = useState<VmDraft>();
  const [sshKeyError, setSshKeyError] = useState<string>();
  const connectedProjectsSelectionHandled = useRef(false);
  const pricingSettings = useHostPricingSettings();
  // GPU or CPU: what the dialog asks first (capabilities.createDialogGroup of
  // the provider), and whether the full machine and /home options are shown
  const [vmKind, setVmKind] = useState<"gpu" | "cpu">("cpu");
  const [showMachineDetails, setShowMachineDetails] = useState(false);
  const [showHomeOptions, setShowHomeOptions] = useState(false);
  // (a name of its own: radios of one name in a form are one native group)
  const homeModeName = useId();

  useEffect(() => {
    if (!open) return;
    setVmKind(
      findComputeVmProviderUi(initial.provider)?.capabilities
        .createDialogGroup ?? "cpu",
    );
    setShowMachineDetails(false);
    setShowHomeOptions(false);
    connectedProjectsSelectionHandled.current = false;
    form.setFieldsValue({
      funding_source: undefined,
      accept_course_retention: false,
      ...initial,
    });
    setDraft(initial);
    setSortRegionsByPrice(false);
    setUsePersistentHomeVolume(
      initial.create_home_volume === true || !!initial.home_volume,
    );
    setTemporaryHomeChosen(initial.temporary_home === true);
    setBootDiskHomeChosen(false);
    setConfirmedDraft(undefined);
    setSshKeyError(undefined);
  }, [form, initial, open]);

  const api = globalThis.location?.origin ?? "https://cocalc.ai";
  const operatingSystem =
    draft.operating_system ?? initial.operating_system ?? "linux";
  const requestedProvider = draft.provider ?? initial.provider;
  // A provider this page has no adapter for (offered by a newer server, or
  // "Create similar" of such a VM) can't be configured here: the dialog
  // falls back to a known provider and blocks creating until one is chosen.
  const unknownProvider = findComputeVmProviderUi(requestedProvider) == null;
  const provider = unknownProvider
    ? defaultComputeVmProvider(catalog)
    : requestedProvider;
  const providerUi = getComputeVmProviderUi(provider);
  const hostCatalog = providerCatalog(catalog, provider);
  const knownProviders = catalog.providers.filter(
    (value) => findComputeVmProviderUi(value) != null,
  );
  const providersOfKind = (kind: "gpu" | "cpu") =>
    knownProviders.filter(
      (value) =>
        getComputeVmProviderUi(value).capabilities.createDialogGroup === kind,
    );
  // the GPU list: every "gpu" provider's GPU machines (a new VM's /home is
  // empty, so the start time is the provider's own)
  const offers = useMemo(() => gpuOffers(catalog), [catalog]);
  const chosenOfferKey = offers.find(
    (o) =>
      o.provider === provider &&
      o.region === draft.region &&
      o.machineType === draft.machine_type &&
      (o.platform ?? undefined) === (draft.provider_platform ?? undefined),
  )?.key;
  const availableVolumes = volumes.filter(
    (volume) =>
      operatingSystem === "linux" &&
      volume.provider === provider &&
      volume.state === "ready" &&
      volume.attachment_state === "detached",
  );
  const selectedVolume = volumes.find(
    (volume) => volume.name === draft.home_volume,
  );
  const volumeUnsupported =
    catalog.sponsored_home_volumes !== true &&
    ((!!draft.funding_source &&
      (!!draft.create_home_volume || !!draft.home_volume)) ||
      (selectedVolume != null && !!volumeCourseSource(selectedVolume)));
  const creationBlocked =
    catalogLoading ||
    !!creationUnavailable ||
    unknownProvider ||
    fundingUnavailable ||
    recommendationPending ||
    volumeUnsupported ||
    (providerUi.capabilities.homeVolume !== "optional" &&
      operatingSystem === "linux" &&
      !recommendationMode &&
      !draft.create_home_volume &&
      !draft.home_volume &&
      (providerUi.capabilities.homeVolume === "required" ||
        (!draft.temporary_home && !draft.cloud_home)));
  const courseProjectIds = useMemo(
    () => defaultCourseConnectedProjectIds(connectedProjects),
    [connectedProjects],
  );
  const creationProjectId =
    project_id ?? draft.connected_project_ids?.[0] ?? undefined;
  const selection: ProviderSelection = {
    operating_system: operatingSystem,
    architecture: draft.architecture,
    region: draft.region || regionFromZone(draft.zone),
    zone: draft.zone,
    machine_type: draft.machine_type,
    provider_platform: draft.provider_platform,
    gpu_type: draft.gpu_type,
    pricing_model: draft.pricing_model,
    storage_mode: "persistent",
    disk_type: providerUi.capabilities.defaultVolumeDiskType,
    disk_gb: draft.boot_disk_gb,
    funding_mode: draft.funding_mode,
    price_display: "hourly",
    pricing_settings: pricingSettings,
  };
  const hostProvider = hostProviderForVm(provider);
  const rankRegions = (options: HostFieldOption[]) =>
    sortRegionOptionsByPreference({
      options,
      preference: sortRegionsByPrice ? "cheapest" : "closest",
      preferredRegion: preferredR2Region,
    });
  const regionOptions = markRecommendedRegionOption(
    rankRegions(providerUi.regionOptions(hostCatalog, selection)),
  );
  const zoneOptions = providerUi.zoneOptions(hostCatalog, selection);
  const machineOptions =
    sortMachineTypeOptions(
      providerUi.machineOptions(hostCatalog, selection),
      "price",
    ) ?? [];
  const gpuOptions = compatibleOptions(
    (hostProvider
      ? getProviderDescriptor(hostProvider).getOptions(hostCatalog, selection)
          .gpu_type
      : undefined) ?? [],
  );
  const machinePrice =
    providerUi.machinePriceEstimate?.(
      hostCatalog,
      selection,
      pricingSettings,
    ) ??
    (hostProvider
      ? getProviderPriceEstimate(
          hostProvider,
          hostCatalog,
          selection,
          pricingSettings,
        )
      : undefined);
  const standardFallbackPrice =
    draft.pricing_model === "spot" && draft.allow_on_demand_fallback
      ? hostProvider &&
        getProviderPriceEstimate(
          hostProvider,
          hostCatalog,
          { ...selection, pricing_model: "on_demand" },
          pricingSettings,
        )
      : undefined;
  const newVolumeEffectiveSizeGb = effectiveVolumeSizeGb(
    provider,
    draft.new_home_volume_size_gb,
  );
  const newVolumeEstimate =
    draft.create_home_volume && newVolumeEffectiveSizeGb
      ? providerUi.persistentDiskPriceEstimate(
          hostCatalog,
          {
            region: draft.region || regionFromZone(draft.zone),
            zone: draft.zone,
            disk_gb: newVolumeEffectiveSizeGb,
          },
          pricingSettings,
        )
      : undefined;
  const newVolumePrice = newVolumeEstimate?.line_items.find(
    (item) => item.key === "disk",
  );
  // A provider that requires /home: the VM's price includes its volume, and
  // a stopped VM (no boot disk kept) costs only the volume.
  const homeVolumeRequired =
    providerUi.capabilities.homeVolume === "required" &&
    operatingSystem === "linux";
  // a provider whose stop deletes the disk: /home is a volume, unless the
  // user explicitly chose a temporary /home (erased at every stop)
  const homeVolumeExpected =
    providerUi.capabilities.homeVolume !== "optional" &&
    operatingSystem === "linux";
  // the site keeps /home in cloud storage for this provider's VMs (also
  // where /home could stay on a boot disk that a stop keeps, e.g. Nebius)
  const cloudHomeAvailable =
    operatingSystem === "linux" &&
    !recommendationMode &&
    !!catalog?.cloud_home_providers?.includes(provider);
  // no /home volume, where that is a choice to show (cloud storage, a
  // temporary /home, or the boot disk)
  const noVolume =
    (homeVolumeExpected || cloudHomeAvailable) &&
    !homeVolumeRequired &&
    !recommendationMode &&
    !usePersistentHomeVolume;
  const cloudHome = noVolume && cloudHomeAvailable && !!draft.cloud_home;
  const temporaryHome = noVolume && homeVolumeExpected && !cloudHome;
  // cloud /home chosen, then a provider (or site) without it: fall back to
  // a temporary /home, which must be confirmed like any other
  useEffect(() => {
    if (!open || !draft.cloud_home || cloudHomeAvailable) return;
    const patch = {
      cloud_home: false,
      temporary_home: noVolume && homeVolumeExpected,
      accept_temporary_home: false,
    };
    form.setFieldsValue(patch);
    setDraft((current) => ({ ...current, ...patch }));
  }, [
    open,
    draft.cloud_home,
    cloudHomeAvailable,
    noVolume,
    homeVolumeExpected,
    form,
  ]);
  // Without a volume, /home is in cloud storage by default where the site
  // offers it, also on a provider whose stops keep the boot disk (Nebius)
  // and on one that recommends a volume (unless a temporary /home was
  // chosen): the same model on every provider.
  useEffect(() => {
    if (
      !open ||
      !noVolume ||
      (homeVolumeExpected && temporaryHomeChosen) ||
      !cloudHomeAvailable ||
      draft.cloud_home ||
      bootDiskHomeChosen
    ) {
      return;
    }
    const patch = { cloud_home: true, temporary_home: false };
    form.setFieldsValue(patch);
    setDraft((current) => ({ ...current, ...patch }));
  }, [
    open,
    noVolume,
    homeVolumeExpected,
    temporaryHomeChosen,
    cloudHomeAvailable,
    draft.cloud_home,
    bootDiskHomeChosen,
    form,
  ]);
  const homeVolumeEstimate = draft.create_home_volume
    ? newVolumeEstimate
    : selectedVolume
      ? providerUi.persistentDiskPriceEstimate(
          hostCatalog,
          {
            region: selectedVolume.region,
            zone: selectedVolume.zone ?? undefined,
            disk_gb: selectedVolume.effective_size_gb,
          },
          pricingSettings,
        )
      : undefined;
  const price =
    machinePrice && homeVolumeExpected && usePersistentHomeVolume
      ? combinedPriceEstimate(machinePrice, homeVolumeEstimate)
      : machinePrice;
  // a cloud /home VM's stop deletes the boot disk on every provider
  const stoppedVmKeepsBootDisk =
    providerUi.capabilities.stoppedVmKeepsBootDisk && !cloudHome;
  const stoppedPrice = !stoppedVmKeepsBootDisk ? homeVolumeEstimate : undefined;
  const homeSizeGb = draft.create_home_volume
    ? newVolumeEffectiveSizeGb
    : selectedVolume?.effective_size_gb;
  const maximumSpend =
    draft.ttl_minutes && (standardFallbackPrice ?? price)
      ? ((standardFallbackPrice ?? price)!.usd_per_hour * draft.ttl_minutes) /
        60
      : undefined;
  const minimumBootDiskGb =
    operatingSystem === "windows"
      ? 50
      : providerUi.minimumBootDiskGb(hostCatalog, selection);

  const bootDiskFixed = providerUi.capabilities.bootDiskFixedByMachine;
  // a cloud /home boot disk holds /home and is billed only while the VM
  // runs: generous by default where its size is a choice
  useEffect(() => {
    if (!open || !cloudHome || bootDiskFixed) return;
    const current = Number(form.getFieldValue("boot_disk_gb") ?? 0);
    const generous = Math.min(
      Math.max(CLOUD_HOME_DEFAULT_BOOT_DISK_GB, minimumBootDiskGb),
      catalog.limits.max_boot_disk_gb,
    );
    if (current >= generous) return;
    form.setFieldValue("boot_disk_gb", generous);
    setDraft((value) => ({ ...value, boot_disk_gb: generous }));
    // only when cloud /home is chosen: a smaller size set afterwards stays
  }, [open, cloudHome, bootDiskFixed, provider]);
  useEffect(() => {
    if (!open) return;
    const current = Number(form.getFieldValue("boot_disk_gb") ?? 0);
    // a machine-fixed boot disk is exactly the machine's
    if (
      bootDiskFixed
        ? current === minimumBootDiskGb
        : current >= minimumBootDiskGb
    )
      return;
    form.setFieldValue("boot_disk_gb", minimumBootDiskGb);
    setDraft((value) => ({
      ...value,
      boot_disk_gb: minimumBootDiskGb,
    }));
  }, [bootDiskFixed, form, minimumBootDiskGb, open]);

  // A provider that requires /home starts with a new /home volume, unless
  // the site offers cloud /home for it: then /home is in cloud storage by
  // default (a volume is one of the other /home options).
  useEffect(() => {
    if (
      !open ||
      recommendationMode ||
      cloudHomeAvailable ||
      providerUi.capabilities.homeVolume === "optional" ||
      operatingSystem !== "linux" ||
      draft.create_home_volume ||
      draft.home_volume ||
      temporaryHomeChosen
    ) {
      return;
    }
    setUsePersistentHomeVolume(true);
    const patch = {
      home_volume: undefined,
      create_home_volume: true,
      new_home_volume_size_gb: normalizedVolumeSizeGb(
        provider,
        draft.new_home_volume_size_gb,
      ),
    };
    form.setFieldsValue(patch);
    setDraft((current) => ({ ...current, ...patch }));
  }, [
    draft.create_home_volume,
    draft.home_volume,
    form,
    open,
    operatingSystem,
    provider,
    providerUi.capabilities.homeVolume,
    recommendationMode,
    temporaryHomeChosen,
    cloudHomeAvailable,
  ]);

  const patchDraft = (patch: Partial<VmDraft>) => {
    setConfirmedDraft(undefined);
    form.setFieldsValue(patch);
    setDraft((current) => ({ ...current, ...patch }));
  };

  useEffect(() => {
    if (
      !open ||
      !draft.funding_source ||
      connectedProjectsSelectionHandled.current ||
      courseProjectIds.length === 0
    ) {
      return;
    }
    connectedProjectsSelectionHandled.current = true;
    form.setFieldValue("connected_project_ids", courseProjectIds);
    setDraft((current) => ({
      ...current,
      connected_project_ids: courseProjectIds,
    }));
  }, [courseProjectIds, draft.funding_source, form, open]);

  // The preferred machine if this selection offers it, else the first one.
  const chooseMachine = (
    nextSelection: ProviderSelection,
    preferredMachine = draft.machine_type,
  ) => {
    const options = providerUi.machineOptions(hostCatalog, nextSelection);
    return options.some(({ value }) => value === preferredMachine)
      ? preferredMachine
      : options[0]?.value;
  };

  const machinePatch = (
    machine_type?: string,
    nextSelection: ProviderSelection = selection,
  ): Partial<VmDraft> =>
    providerUi.machinePatch(hostCatalog, nextSelection, machine_type, {
      bootDiskGb: draft.boot_disk_gb,
    });

  // Another provider, with its default placement; extra fields (a chosen
  // machine) are applied on top. /home choices start over for it.
  const switchProvider = (
    nextProvider: ManagedComputeProviderId,
    extra: Partial<VmDraft> = {},
  ) => {
    const nextUi = getComputeVmProviderUi(nextProvider);
    const placement =
      nextProvider === provider && Object.keys(extra).length > 0
        ? {}
        : nextUi.defaultPlacement({
            catalog,
            hostCatalog: providerCatalog(catalog, nextProvider),
            selection,
            bootDiskGb: draft.boot_disk_gb,
          });
    const patch: Partial<VmDraft> = { ...placement, ...extra };
    patchDraft({
      provider: nextProvider,
      ...patch,
      allow_on_demand_fallback: patch.pricing_model === "spot",
      home_volume: undefined,
      create_home_volume: false,
      new_home_volume_size_gb: normalizedVolumeSizeGb(
        nextProvider,
        draft.new_home_volume_size_gb,
      ),
      temporary_home: false,
    });
    setUsePersistentHomeVolume(false);
    // the new provider's default applies again
    setTemporaryHomeChosen(false);
  };

  // A machine from the GPU list: its provider, region and machine, on demand.
  const chooseOffer = (offer: GpuOffer) => {
    const nextUi = getComputeVmProviderUi(offer.provider);
    const nextSelection: ProviderSelection = {
      ...selection,
      operating_system: "linux",
      region: offer.region,
      zone: undefined,
    };
    switchProvider(offer.provider, {
      operating_system: "linux",
      architecture: nextUi.architectures[0],
      region: offer.region,
      zone: undefined,
      provider_platform: offer.platform,
      gpu_type: offer.gpuLabel,
      gpu_count: offer.gpuCount,
      pricing_model: "on_demand",
      ...nextUi.machinePatch(
        providerCatalog(catalog, offer.provider),
        nextSelection,
        offer.machineType,
        { bootDiskGb: draft.boot_disk_gb },
      ),
    });
  };

  // GPU: the cheapest GPU machine (unless one is already chosen); CPU: the
  // first general-purpose provider's default machine.
  const chooseKind = (kind: "gpu" | "cpu") => {
    setVmKind(kind);
    setShowMachineDetails(false);
    if (kind === "gpu") {
      if (chosenOfferKey) return;
      const cheapest = filterGpuOffers(offers, {}, "price")[0];
      if (cheapest) chooseOffer(cheapest);
      return;
    }
    if (providerUi.capabilities.createDialogGroup === "cpu") return;
    const cpuProvider = providersOfKind("cpu")[0];
    if (cpuProvider) switchProvider(cpuProvider);
  };

  const withResolvedSshKey = (values: VmDraft): VmDraft => ({
    ...values,
    expected_home_volume_funding_version:
      selectedVolume?.funding_status?.funding_version,
    ssh_public_key:
      project_id && values.use_project_ssh_key
        ? (projectSshPublicKey ?? "")
        : values.ssh_public_key,
  });

  const priceSummary = (
    <Popover
      trigger="click"
      placement="topLeft"
      title="Estimated price"
      content={
        <Space
          direction="vertical"
          size={10}
          style={{ width: 480, maxWidth: "80vw" }}
        >
          {price && (
            <HostPriceBreakdown
              estimate={price}
              title="Itemized running cost"
              compact
            />
          )}
          {operatingSystem === "windows" && (
            <Text strong>
              The Windows Server license is charged only while this VM is
              running. It does not accrue while the VM is stopped.
            </Text>
          )}
          {standardFallbackPrice && (
            <Text>
              Standard fallback: {standardFallbackPrice.hourly_label} (
              {standardFallbackPrice.monthly_label}).
            </Text>
          )}
          {stoppedPrice && (
            <HostPriceBreakdown
              estimate={stoppedPrice}
              title="Stopped cost (/home volume only)"
              compact
            />
          )}
          <Text type="secondary">
            {stoppedVmKeepsBootDisk
              ? "The persistent boot disk continues to cost money while the VM is stopped. "
              : "While stopped, only the /home volume is charged. "}
            Public Internet egress costs {egressPriceLabel(provider)}
            {!providerUi.capabilities.egressBilled
              ? "."
              : draft.funding_mode === "site-funded"
                ? " and is paid by the site."
                : " and is billed separately."}
            {providerUi.capabilities.egressBilled &&
              " It appears as one purchase per VM per calendar month, about five minutes behind. TCP ports 22 and 443 are public; you manage any HTTPS server and its certificate."}
          </Text>
          {maximumSpend != null && (
            <Text strong>
              Maximum compute and storage spend through the deletion deadline:{" "}
              {formatMaximumSpend(maximumSpend)}
              {!providerUi.capabilities.egressBilled ||
              draft.funding_mode === "site-funded"
                ? "."
                : ` + $${providerUi.egressUsdPerGb.toFixed(2)}/GB public egress.`}
            </Text>
          )}
        </Space>
      }
    >
      <Button type="text" style={{ paddingInline: 4, fontWeight: 600 }}>
        {price
          ? `Estimated price: ${price.hourly_label} (${price.monthly_label})${
              stoppedPrice ? ` · stopped: ${stoppedPrice.monthly_label}` : ""
            }`
          : "Price estimate unavailable for this selection"}
      </Button>
    </Popover>
  );

  const reviewCreate = () => {
    if (
      creationBlocked ||
      (selectedVolume && volumeFundingUnavailable(selectedVolume))
    )
      return;
    void form
      .validateFields()
      .then(
        (values) => setConfirmedDraft(withResolvedSshKey(values)),
        ignoreValidationErrors,
      );
  };

  return (
    <Modal
      open={open}
      title={
        recommendationMode
          ? "Configure recommended virtual machine"
          : initial.name
            ? `Create ${initial.name}`
            : "Create virtual machine"
      }
      onCancel={onCancel}
      footer={
        recommendationMode ? (
          <Flex justify="flex-end" gap={8}>
            <Button disabled={saving} onClick={onCancel}>
              Cancel
            </Button>
            <Button
              type="primary"
              loading={saving}
              disabled={creationBlocked || saving || !price}
              onClick={() =>
                void form
                  .validateFields()
                  .then((values) => onCreate(values), ignoreValidationErrors)
              }
            >
              Apply recommendation
            </Button>
          </Flex>
        ) : (
          <Flex vertical gap={12}>
            {error && (
              <Alert
                showIcon
                type="error"
                title="Unable to create VM"
                description={error}
                style={{ textAlign: "left" }}
              />
            )}
            <Flex justify="space-between" align="center" gap={8} wrap>
              {priceSummary}
              <Flex gap={8}>
                <Button disabled={saving} onClick={onCancel}>
                  Cancel
                </Button>
                <Popconfirm
                  open={!creationBlocked && confirmedDraft != null}
                  title={`Create ${confirmedDraft?.name ?? "this VM"}?`}
                  description={
                    confirmedDraft && (
                      <Space direction="vertical" size={2}>
                        <Text>
                          {confirmedDraft.operating_system === "windows"
                            ? "Windows Server 2022"
                            : "Ubuntu 24.04"}{" "}
                          · {confirmedDraft.machine_type} ·{" "}
                          {confirmedDraft.zone ?? confirmedDraft.region}
                        </Text>
                        <Text strong>
                          Boot disk: {confirmedDraft.boot_disk_gb} GB
                        </Text>
                        {confirmedDraft.funding_source && (
                          <>
                            <Text strong>
                              VM compute paid from your selected course
                              allowance. No automatic charge to your personal
                              account.
                            </Text>
                            <Text>
                              Course funding reserves up to 72 hours of stopped
                              boot storage. An earlier deletion deadline still
                              applies. Deletion permanently removes software and
                              data on this VM, not notebooks saved in your
                              CoCalc project. VM files are not backed up
                              automatically.
                            </Text>
                          </>
                        )}
                        <Text>
                          Pricing: {pricingLabel(confirmedDraft.pricing_model)}
                          {price
                            ? ` · ${price.hourly_label} (${price.monthly_label})`
                            : " · price unavailable"}
                        </Text>
                        <Text>
                          Home:{" "}
                          {confirmedDraft.create_home_volume
                            ? `new ${confirmedDraft.new_home_volume_size_gb} GB persistent volume`
                            : confirmedDraft.home_volume
                              ? `persistent volume ${confirmedDraft.home_volume}`
                              : confirmedDraft.cloud_home
                                ? "cloud storage (restored at start, saved every 15 minutes and at stop)"
                                : confirmedDraft.temporary_home
                                  ? "temporary (erased at every stop)"
                                  : "boot disk"}
                        </Text>
                        <Text type="secondary">
                          {/* a VM whose stop keeps no boot disk gets a new
                              one, of a size chosen at the start, unless the
                              machine fixes it */}
                          {!bootDiskFixed &&
                          !(
                            providerUi.capabilities.stoppedVmKeepsBootDisk &&
                            !confirmedDraft.cloud_home
                          )
                            ? "Each start creates a new boot disk; you can change its size when starting."
                            : "The boot disk size cannot currently be changed after creation."}
                        </Text>
                        {selectedVolume && (
                          <VolumeFundingStatus volume={selectedVolume} />
                        )}
                        {confirmedDraft.temporary_home &&
                          !confirmedDraft.cloud_home && (
                            <Text type="danger" strong>
                              /home is temporary: everything in it is erased
                              every time this VM stops.
                            </Text>
                          )}
                        {confirmedDraft.create_home_volume &&
                          confirmedDraft.funding_source && (
                            <VolumeRetentionNotice />
                          )}
                        <Text>
                          Connected projects:{" "}
                          {confirmedDraft.connected_project_ids?.length ?? 0}
                        </Text>
                      </Space>
                    )
                  }
                  okText="Create VM"
                  cancelText="Review"
                  okButtonProps={{ loading: saving }}
                  styles={{ root: { maxWidth: 480 } }}
                  onConfirm={() => {
                    if (
                      creationBlocked ||
                      !confirmedDraft ||
                      (selectedVolume &&
                        volumeFundingUnavailable(selectedVolume))
                    )
                      return;
                    const values = confirmedDraft;
                    setConfirmedDraft(undefined);
                    void onCreate(values);
                  }}
                  onCancel={() => setConfirmedDraft(undefined)}
                >
                  <Button
                    type="primary"
                    loading={saving}
                    disabled={
                      creationBlocked ||
                      saving ||
                      (selectedVolume != null &&
                        volumeFundingUnavailable(selectedVolume)) ||
                      (!!draft.funding_source &&
                        !!draft.create_home_volume &&
                        !draft.accept_course_retention) ||
                      (draft.create_home_volume && !newVolumePrice)
                    }
                    onClick={reviewCreate}
                  >
                    Create VM
                  </Button>
                </Popconfirm>
              </Flex>
            </Flex>
          </Flex>
        )
      }
      styles={{
        body: {
          maxHeight: "calc(100vh - 190px)",
          overflowY: "auto",
          paddingInlineEnd: 36,
        },
      }}
      width={920}
    >
      {catalogLoading ? (
        <Alert
          showIcon
          type="info"
          title="Loading VM catalog"
          description="Fetching machine choices, funding options, and prices."
          style={{ marginBottom: 16 }}
        />
      ) : unknownProvider ? (
        <Alert
          showIcon
          type="warning"
          title={`This page can't configure ${requestedProvider} VMs`}
          description={`${UNKNOWN_PROVIDER_ACTION_REASON} Or choose another cloud provider below.`}
          style={{ marginBottom: 16 }}
        />
      ) : creationUnavailable ? (
        <Alert
          showIcon
          type="warning"
          title={
            onRetryCatalog
              ? "Unable to load VM catalog"
              : "VM creation unavailable"
          }
          description={creationUnavailable}
          action={
            onRetryCatalog && (
              <Button onClick={onRetryCatalog}>Retry catalog</Button>
            )
          }
          style={{ marginBottom: 16 }}
        />
      ) : null}
      <Form<VmDraft>
        form={form}
        layout="vertical"
        initialValues={initial}
        onValuesChange={(changedValues) => {
          const retention = Object.prototype.hasOwnProperty.call(
            changedValues,
            "funding_source",
          )
            ? { accept_course_retention: false }
            : {};
          if ("accept_course_retention" in retention)
            form.setFieldsValue(retention);
          setDraft((current) => ({
            ...current,
            ...changedValues,
            ...retention,
          }));
          setConfirmedDraft(undefined);
          setRecommendationEditVersion((version) => version + 1);
        }}
      >
        {intro}
        {!recommendationMode && (
          <VmKindChooser
            value={vmKind}
            gpuAvailable={offers.length > 0}
            disabled={saving}
            onChange={chooseKind}
          />
        )}
        {!recommendationMode && <VmFormSection title="Name and funding" />}
        {!recommendationMode ? (
          <Flex gap={12} wrap>
            <Form.Item
              name="name"
              label="Name"
              rules={[
                {
                  required: true,
                  whitespace: true,
                  message: "Enter a name for this VM.",
                },
                {
                  pattern: /^[a-z][a-z0-9-]{0,31}$/,
                  message:
                    "Use at most 32 lowercase letters, digits, or hyphens.",
                },
              ]}
              style={{ flex: "1 1 220px" }}
            >
              <Input autoFocus placeholder="e.g. llama-benchmark" />
            </Form.Item>
            {/* chosen in the one Funding picker below */}
            <Form.Item
              name="funding_mode"
              hidden
              required={false}
              rules={[{ required: true }]}
            >
              <Input />
            </Form.Item>
          </Flex>
        ) : (
          <>
            <Form.Item name="name" hidden>
              <Input />
            </Form.Item>
            <Form.Item name="funding_mode" hidden>
              <Input />
            </Form.Item>
          </>
        )}
        {!recommendationMode && (
          <Form.Item
            name="funding_source"
            label="Funding"
            style={{ flex: "1 1 320px" }}
          >
            <ComputeFundingSelect
              disabled={saving}
              defaultToCourseFunding={open}
              modes={catalog.funding_modes}
              mode={draft.funding_mode}
              onModeChange={(funding_mode) =>
                patchDraft({
                  funding_mode: funding_mode as VmDraft["funding_mode"],
                  allow_on_demand_fallback: false,
                })
              }
              onChange={(funding_source) => {
                connectedProjectsSelectionHandled.current = funding_source
                  ? courseProjectIds.length > 0
                  : false;
                patchDraft({
                  funding_source,
                  ...(funding_source
                    ? { connected_project_ids: courseProjectIds }
                    : undefined),
                });
              }}
              onLaneChange={(funding_mode) =>
                patchDraft({
                  funding_mode,
                  allow_on_demand_fallback: false,
                })
              }
              onUnavailable={setFundingUnavailable}
              onSourceLoaded={setRecommendedSource}
            />
          </Form.Item>
        )}
        {!recommendationMode &&
          recommendedSource?.grant_id === draft.funding_source?.grant_id &&
          !!recommendedSource?.recommended_vm_templates?.length && (
            <CourseVmTemplateSelect
              templates={recommendedSource.recommended_vm_templates}
              sourceKey={`${recommendedSource.payer_account_id}:${recommendedSource.pool_id}:${recommendedSource.grant_id}`}
              fundingMode={draft.funding_mode}
              disabled={saving}
              defaultToFirst
              onPendingChange={setRecommendationPending}
              resetKey={recommendationEditVersion}
              onApply={(config, freshCatalog) => {
                setRecommendationCatalog(freshCatalog);
                setConfirmedDraft(undefined);
                patchDraft(config);
              }}
            />
          )}
        <VmFormSection
          title={
            vmKind === "gpu" && !recommendationMode ? "GPU machine" : "Machine"
          }
        />
        {vmKind === "gpu" && !recommendationMode && (
          <GpuOfferPicker
            offers={offers}
            value={chosenOfferKey}
            onChange={chooseOffer}
            disabled={saving || selectedVolume != null}
          />
        )}
        <div
          style={{
            display:
              vmKind === "gpu" && !recommendationMode && !showMachineDetails
                ? "none"
                : undefined,
          }}
        >
          <Flex gap={12} wrap>
            <Form.Item
              name="operating_system"
              label="Operating system"
              required={false}
              rules={[{ required: true }]}
              style={{ flex: "1 1 260px" }}
            >
              <Select
                options={catalog.operating_systems.map((entry) => ({
                  value: entry.value,
                  label: entry.label,
                }))}
                onChange={(nextOs: "linux" | "windows") => {
                  if (nextOs === "windows") {
                    // Windows runs only where a provider supports it.
                    const windowsProvider =
                      knownProviders.find(
                        (value) =>
                          getComputeVmProviderUi(value).capabilities
                            .windowsSupported,
                      ) ?? provider;
                    const windowsPlacement = getComputeVmProviderUi(
                      windowsProvider,
                    ).defaultPlacement({
                      catalog,
                      hostCatalog: providerCatalog(catalog, windowsProvider),
                      selection: { ...selection, operating_system: "windows" },
                      bootDiskGb: draft.boot_disk_gb,
                    });
                    patchDraft({
                      operating_system: "windows",
                      provider: windowsProvider,
                      architecture: "x86_64",
                      region: windowsPlacement.region,
                      zone: windowsPlacement.zone,
                      machine_type: windowsPlacement.machine_type,
                      provider_platform: undefined,
                      gpu_type: undefined,
                      gpu_count: 0,
                      home_volume: undefined,
                      create_home_volume: false,
                      boot_disk_gb: Math.max(
                        Number(draft.boot_disk_gb ?? 0),
                        80,
                      ),
                    });
                  } else {
                    patchDraft({ operating_system: "linux" });
                  }
                  if (nextOs === "windows") {
                    setUsePersistentHomeVolume(false);
                  }
                }}
              />
            </Form.Item>
            <Form.Item
              name="provider"
              label="Cloud provider"
              required={false}
              rules={[{ required: true }]}
              style={{ flex: "1 1 220px" }}
              // the simple CPU view: the general-purpose provider, chosen
              hidden={
                vmKind === "cpu" &&
                !recommendationMode &&
                !showMachineDetails &&
                providersOfKind("cpu").length === 1 &&
                providerUi.capabilities.createDialogGroup === "cpu"
              }
            >
              <Select
                disabled={operatingSystem === "windows"}
                options={knownProviders
                  .filter(
                    (value) =>
                      operatingSystem !== "windows" ||
                      getComputeVmProviderUi(value).capabilities
                        .windowsSupported,
                  )
                  .map((value) => ({
                    value,
                    label: computeVmProviderLabel(value),
                  }))}
                onChange={(nextProvider: ManagedComputeProviderId) =>
                  switchProvider(nextProvider)
                }
              />
            </Form.Item>
            <Form.Item
              name="architecture"
              label="Architecture"
              required={false}
              rules={[{ required: true }]}
              // only a choice where the provider offers more than one, and
              // (ARM) one of the "more machine options" in the CPU view
              hidden={
                providerUi.architectures.length < 2 ||
                (vmKind === "cpu" && !recommendationMode && !showMachineDetails)
              }
              style={{ flex: "1 1 180px", order: -1 }}
            >
              <Radio.Group
                optionType="button"
                buttonStyle="solid"
                disabled={
                  providerUi.architectures.length < 2 ||
                  operatingSystem === "windows"
                }
                onChange={(event) => {
                  const architecture = event.target.value as "x86_64" | "arm64";
                  const architectureSelection: ProviderSelection = {
                    ...selection,
                    architecture,
                    machine_type: undefined,
                    gpu_type: undefined,
                    region: undefined,
                    zone: undefined,
                  };
                  const compatibleRegions = rankRegions(
                    providerUi.regionOptions(
                      hostCatalog,
                      architectureSelection,
                    ),
                  );
                  const region = compatibleRegions.some(
                    (option) => option.value === draft.region,
                  )
                    ? draft.region
                    : compatibleRegions[0]?.value;
                  const zoneSelection = {
                    ...architectureSelection,
                    region,
                  };
                  const compatibleZones = providerUi.zoneOptions(
                    hostCatalog,
                    zoneSelection,
                  );
                  const zone = compatibleZones.some(
                    (option) => option.value === draft.zone,
                  )
                    ? draft.zone
                    : compatibleZones[0]?.value;
                  const machineSelection = { ...zoneSelection, zone };
                  const machine_type = providerUi.machineOptions(
                    hostCatalog,
                    machineSelection,
                  )[0]?.value;
                  patchDraft({
                    architecture,
                    region,
                    zone,
                    gpu_type: undefined,
                    ...machinePatch(machine_type, machineSelection),
                  });
                }}
              >
                <Radio.Button value="x86_64">x86-64</Radio.Button>
                <Radio.Button value="arm64">ARM64</Radio.Button>
              </Radio.Group>
            </Form.Item>
          </Flex>
          {providerUi.placementPicker === "capacity-picker" &&
            providerUi.CapacityPicker && (
              <>
                <Form.Item name="region" hidden rules={[{ required: true }]}>
                  <Input />
                </Form.Item>
                <Form.Item
                  name="machine_type"
                  hidden
                  rules={[{ required: true }]}
                >
                  <Input />
                </Form.Item>
                <Form.Item name="provider_platform" hidden>
                  <Input />
                </Form.Item>
                <Form.Item name="pricing_model" hidden>
                  <Input />
                </Form.Item>
                <Form.Item label={`Available ${providerUi.label} machines`}>
                  <providerUi.CapacityPicker
                    catalog={hostCatalog}
                    selection={selection}
                    disabled={selectedVolume != null}
                    onPricingModelChange={(pricing_model) => {
                      patchDraft({
                        pricing_model,
                        allow_on_demand_fallback: pricing_model === "spot",
                      });
                    }}
                    onSelect={(choice) => {
                      const choiceSelection = {
                        ...selection,
                        region: choice.region,
                        zone: undefined,
                      };
                      patchDraft({
                        region: choice.region,
                        zone: undefined,
                        provider_platform: choice.platform,
                        gpu_type: choice.gpuLabel,
                        gpu_count: choice.gpuCount,
                        ...machinePatch(choice.machineType, choiceSelection),
                      });
                    }}
                  />
                </Form.Item>
              </>
            )}
          {providerUi.placementPicker === "fields" && (
            <Flex gap={12} wrap>
              <Form.Item
                name="region"
                required={false}
                label={
                  <Flex align="center" justify="space-between" gap={12}>
                    <span>Region</span>
                    <Space size={6}>
                      <Text type="secondary" style={{ fontWeight: 400 }}>
                        Sort by price
                      </Text>
                      <Switch
                        size="small"
                        checked={sortRegionsByPrice}
                        onChange={setSortRegionsByPrice}
                      />
                    </Space>
                  </Flex>
                }
                rules={[{ required: true }]}
                style={{ flex: "1 1 280px" }}
              >
                <HostOptionsSelect
                  options={regionOptions}
                  disabled={selectedVolume != null || !regionOptions.length}
                  placeholder={
                    regionOptions.length
                      ? "Select a region"
                      : "No regions available"
                  }
                  onChange={(region) => {
                    const nextSelection = {
                      ...selection,
                      region,
                      zone: undefined,
                    };
                    const nextZone = providerUi.zoneOptions(
                      hostCatalog,
                      nextSelection,
                    )[0]?.value;
                    const zoneSelection = { ...nextSelection, zone: nextZone };
                    patchDraft({
                      region,
                      zone: nextZone,
                      ...machinePatch(
                        chooseMachine(zoneSelection),
                        zoneSelection,
                      ),
                    });
                  }}
                />
              </Form.Item>
              <Form.Item
                name="zone"
                label="Zone"
                required={false}
                rules={[{ required: providerUi.capabilities.supportsZones }]}
                style={{ flex: "1 1 280px" }}
                // (the region's default zone, unless chosen under "more
                //  machine options")
                hidden={
                  vmKind === "cpu" && !recommendationMode && !showMachineDetails
                }
              >
                {!providerUi.capabilities.supportsZones ? (
                  <Input disabled placeholder="Provider-managed location" />
                ) : zoneOptions.length ? (
                  <HostOptionsSelect
                    options={zoneOptions}
                    disabled={selectedVolume != null}
                    onChange={(zone) => {
                      const zoneSelection = { ...selection, zone };
                      patchDraft({
                        zone,
                        ...machinePatch(
                          chooseMachine(zoneSelection),
                          zoneSelection,
                        ),
                      });
                    }}
                  />
                ) : (
                  <Input disabled={selectedVolume != null} />
                )}
              </Form.Item>
            </Flex>
          )}
          {!!hostProvider &&
            getProviderDescriptor(hostProvider).supports.gpuType &&
            operatingSystem === "linux" &&
            draft.architecture !== "arm64" &&
            gpuOptions.length > 0 && (
              <Flex
                gap={12}
                wrap
                // (kept mounted in the simple CPU view, so its values are
                //  still submitted: a GPU on a CPU provider is an advanced
                //  choice)
                style={{
                  display:
                    vmKind === "cpu" &&
                    !showMachineDetails &&
                    !recommendationMode
                      ? "none"
                      : undefined,
                }}
              >
                <Form.Item
                  name="gpu_type"
                  label="GPU"
                  style={{ flex: "1 1 280px" }}
                >
                  <HostOptionsSelect
                    options={gpuOptions}
                    placeholder="No GPU"
                    onChange={(value) => {
                      const gpu_type = value === "none" ? undefined : value;
                      if (providerUi.placementPicker !== "fields") {
                        patchDraft({ gpu_type });
                        return;
                      }
                      // A GPU limits the regions, zones and machines: keep the
                      // current ones where they still fit.
                      const baseSelection: ProviderSelection = {
                        ...selection,
                        architecture: "x86_64",
                        gpu_type,
                        machine_type: undefined,
                        region: undefined,
                        zone: undefined,
                      };
                      const regions = rankRegions(
                        providerUi.regionOptions(hostCatalog, baseSelection),
                      );
                      const region = regions.some(
                        ({ value }) => value === draft.region,
                      )
                        ? draft.region
                        : regions[0]?.value;
                      const regionSelection = { ...baseSelection, region };
                      const zones = providerUi.zoneOptions(
                        hostCatalog,
                        regionSelection,
                      );
                      const zone = zones.some(
                        ({ value }) => value === draft.zone,
                      )
                        ? draft.zone
                        : zones[0]?.value;
                      const machineSelection = { ...regionSelection, zone };
                      const machine_type = chooseMachine(
                        machineSelection,
                        undefined,
                      );
                      patchDraft({
                        architecture: "x86_64",
                        gpu_type,
                        region,
                        zone,
                        ...machinePatch(machine_type, machineSelection),
                      });
                    }}
                  />
                </Form.Item>
                <Form.Item
                  name="gpu_count"
                  label="GPU count"
                  style={{ flex: "1 1 160px" }}
                >
                  <InputNumber disabled min={0} max={8} />
                </Form.Item>
              </Flex>
            )}
          <Flex gap={12} wrap>
            {providerUi.placementPicker === "fields" && (
              <Form.Item
                name="machine_type"
                required={false}
                label="Machine"
                rules={[{ required: true }]}
                style={{ flex: "1 1 260px" }}
              >
                <HostOptionsSelect
                  options={machineOptions}
                  disabled={machineOptions.length === 0}
                  placeholder="Select a machine available in this zone"
                  onChange={(machine_type) => {
                    patchDraft(machinePatch(machine_type));
                  }}
                />
              </Form.Item>
            )}
            {bootDiskFixed && (
              <Text
                type="secondary"
                style={{
                  flex: "1 1 260px",
                  marginTop: providerUi.placementPicker === "fields" ? 34 : -12,
                  marginBottom: 16,
                }}
              >
                Boot disk: {minimumBootDiskGb} GB (fixed by the machine type)
              </Text>
            )}
            <Form.Item
              name="boot_disk_gb"
              label="Boot disk (GB)"
              hidden={bootDiskFixed}
              required={false}
              rules={[
                { required: true },
                {
                  validator: async (_rule, value) => {
                    const size = Number(value);
                    if (bootDiskFixed) {
                      if (size !== minimumBootDiskGb) {
                        throw new Error(
                          `The boot disk of this machine is ${minimumBootDiskGb} GB.`,
                        );
                      }
                      return;
                    }
                    if (
                      !Number.isInteger(size) ||
                      size < minimumBootDiskGb ||
                      size > catalog.limits.max_boot_disk_gb
                    ) {
                      throw new Error(
                        `Enter a whole number from ${minimumBootDiskGb} to ${catalog.limits.max_boot_disk_gb} GB.`,
                      );
                    }
                  },
                },
              ]}
              style={{ flex: "0 1 150px" }}
            >
              <InputNumber
                placeholder={`${minimumBootDiskGb}-${catalog.limits.max_boot_disk_gb}`}
              />
            </Form.Item>
            {stoppedVmKeepsBootDisk && (
              <Text
                type="secondary"
                style={{ flex: "1 1 260px", marginTop: 34, fontSize: 12 }}
              >
                Boot disks cannot currently be enlarged after VM creation.
              </Text>
            )}
            {cloudHome && !bootDiskFixed && (
              <Text
                type="secondary"
                style={{ flex: "1 1 260px", marginTop: 34, fontSize: 12 }}
              >
                {CLOUD_HOME_BOOT_DISK_NOTE}
              </Text>
            )}
          </Flex>
        </div>
        {!recommendationMode && (
          <Button
            type="link"
            style={{ paddingLeft: 0, marginBottom: 8 }}
            aria-expanded={showMachineDetails}
            onClick={() => setShowMachineDetails(!showMachineDetails)}
          >
            {showMachineDetails
              ? "Hide machine details"
              : vmKind === "gpu"
                ? "Machine details, CPU-only machines and other options"
                : "More machine options (GPUs, other providers)"}
          </Button>
        )}
        {!recommendationMode && operatingSystem === "linux" && (
          <VmFormSection title="Storage" />
        )}
        {!recommendationMode && operatingSystem === "linux" && cloudHome && (
          <Flex gap={8} align="baseline" wrap style={{ marginBottom: 12 }}>
            <Text>
              <Text strong>/home is saved to the cloud.</Text> Your files are
              kept when the VM stops and follow it to another GPU or provider.
            </Text>
            <Button
              type="link"
              style={{ padding: 0 }}
              aria-expanded={showHomeOptions}
              onClick={() => setShowHomeOptions(!showHomeOptions)}
            >
              {showHomeOptions ? "Hide /home options" : "Other /home options"}
            </Button>
          </Flex>
        )}
        {!recommendationMode && operatingSystem === "linux" && (
          <>
            <div
              style={{
                display:
                  !recommendationMode && cloudHome && !showHomeOptions
                    ? "none"
                    : undefined,
              }}
            >
              <Form.Item
                name="create_home_volume"
                hidden
                valuePropName="checked"
              >
                <Checkbox />
              </Form.Item>
              <Form.Item name="home_volume" hidden>
                <Input />
              </Form.Item>
              <Form.Item name="temporary_home" hidden valuePropName="checked">
                <Checkbox />
              </Form.Item>
              <Form.Item name="cloud_home" hidden valuePropName="checked">
                <Checkbox />
              </Form.Item>
              <Form.Item
                style={{ marginBottom: usePersistentHomeVolume ? 8 : 16 }}
              >
                <Checkbox
                  checked={usePersistentHomeVolume}
                  disabled={homeVolumeRequired}
                  onChange={(event) => {
                    if (event.target.checked) {
                      setUsePersistentHomeVolume(true);
                      setTemporaryHomeChosen(false);
                      patchDraft({
                        home_volume: undefined,
                        create_home_volume: true,
                        temporary_home: false,
                        cloud_home: false,
                        new_home_volume_size_gb: normalizedVolumeSizeGb(
                          provider,
                          draft.new_home_volume_size_gb,
                        ),
                      });
                    } else {
                      setUsePersistentHomeVolume(false);
                      setTemporaryHomeChosen(homeVolumeExpected);
                      // without a volume: cloud /home where the site offers
                      // it (nothing is lost at a stop), else temporary
                      patchDraft({
                        home_volume: undefined,
                        create_home_volume: false,
                        temporary_home:
                          homeVolumeExpected && !cloudHomeAvailable,
                        cloud_home: cloudHomeAvailable,
                        accept_temporary_home: false,
                      });
                    }
                  }}
                >
                  Persistent home volume mounted at <Text code>/home/user</Text>
                  {homeVolumeRequired && ` (required for ${providerUi.label})`}
                  {(homeVolumeExpected || cloudHomeAvailable) &&
                    !homeVolumeRequired &&
                    (cloudHomeAvailable
                      ? " (or, without a volume, keep /home in cloud storage)"
                      : " (recommended: without it, /home is erased every time the VM stops)")}
                </Checkbox>
              </Form.Item>
              {noVolume && cloudHomeAvailable && (
                <Form.Item
                  label="Without a volume, /home is"
                  style={{ marginBottom: 8 }}
                >
                  <Radio.Group
                    name={homeModeName}
                    aria-label="Without a volume, /home is"
                    value={
                      cloudHome
                        ? "cloud"
                        : homeVolumeExpected
                          ? "temporary"
                          : "boot-disk"
                    }
                    onChange={(event) => {
                      const cloud = event.target.value === "cloud";
                      setBootDiskHomeChosen(!cloud && !homeVolumeExpected);
                      // (a chosen temporary /home stays chosen: cloud /home
                      //  is only the default)
                      setTemporaryHomeChosen(!cloud && homeVolumeExpected);
                      patchDraft({
                        cloud_home: cloud,
                        temporary_home: !cloud && homeVolumeExpected,
                        accept_temporary_home: false,
                      });
                    }}
                  >
                    <Space direction="vertical">
                      <Radio value="cloud">
                        Saved in cloud storage (recommended): restored when the
                        VM starts, saved every 15 minutes and when it stops
                      </Radio>
                      {homeVolumeExpected ? (
                        <Radio value="temporary">
                          Temporary: erased every time the VM stops
                        </Radio>
                      ) : (
                        <Radio value="boot-disk">
                          On the boot disk: kept while the VM is stopped, and
                          the disk is billed then
                        </Radio>
                      )}
                    </Space>
                  </Radio.Group>
                </Form.Item>
              )}
              {cloudHome && (
                <Alert
                  showIcon
                  type="info"
                  title="/home in cloud storage"
                  description={
                    <>
                      <Text code>/home/user</Text> is restored onto the VM when
                      it starts and saved every 15 minutes and before it stops,
                      so a stop keeps your notebooks, packages and results. If
                      the VM crashes, you get the last save. The VM is ready
                      only after /home is restored.
                    </>
                  }
                  style={{ marginBottom: 12 }}
                />
              )}
              {cloudHome && (
                <CloudHomeRegionField
                  regions={catalog?.cloud_home_regions ?? []}
                  vmRegion={selection.region}
                  disabled={saving}
                />
              )}
              {temporaryHome && (
                <Alert
                  showIcon
                  type="error"
                  title="Temporary /home: erased every time this VM stops"
                  description={
                    <>
                      <div style={{ marginBottom: 8 }}>
                        Without a home volume, <Text code>/home/user</Text> is
                        on this VM&apos;s own disk, and {providerUi.label}{" "}
                        deletes that disk whenever the VM stops, including at
                        its automatic stop time. Notebooks, installed packages,
                        downloaded models and results in <Text code>/home</Text>{" "}
                        are lost at every stop. Keep a home volume for anything
                        you want to keep, or copy it elsewhere before the VM
                        stops.
                      </div>
                      <Form.Item
                        name="accept_temporary_home"
                        valuePropName="checked"
                        style={{ marginBottom: 0 }}
                        rules={[
                          {
                            validator: (_, value) =>
                              value
                                ? Promise.resolve()
                                : Promise.reject(
                                    Error(
                                      "Confirm that /home is erased every time this VM stops, or keep a home volume.",
                                    ),
                                  ),
                          },
                        ]}
                      >
                        <Checkbox>
                          I understand that everything in /home is erased every
                          time this VM stops.
                        </Checkbox>
                      </Form.Item>
                    </>
                  }
                  style={{ marginBottom: 12 }}
                />
              )}
              {!temporaryHome &&
                stopKeepsHomeOnlyNote(provider, homeSizeGb) && (
                  <Alert
                    showIcon
                    type="info"
                    title={stopKeepsHomeOnlyNote(provider, homeSizeGb)}
                    style={{ marginBottom: 12 }}
                  />
                )}
              {usePersistentHomeVolume && (
                <Form.Item
                  label="Home volume"
                  style={{ marginBottom: draft.create_home_volume ? 12 : 16 }}
                >
                  <Select
                    aria-label="Home volume"
                    value={
                      draft.create_home_volume ? "__new__" : draft.home_volume
                    }
                    options={[
                      {
                        value: "__new__",
                        label: "Create a new persistent home volume",
                      },
                      ...availableVolumes.map((volume) => ({
                        value: volume.name,
                        label: `${volume.name} · ${volumeFundingLabel(volume)} · ${volume.effective_size_gb} GB · ${volume.region}${volume.zone ? `/${volume.zone}` : ""}${
                          volume.region === draft.region &&
                          (!volume.zone || volume.zone === draft.zone)
                            ? ""
                            : " · unavailable in this location"
                        }`,
                        disabled:
                          volumeFundingUnavailable(volume) ||
                          volume.region !== draft.region ||
                          (!!volume.zone && volume.zone !== draft.zone),
                      })),
                    ]}
                    onChange={(value) => {
                      if (value === "__new__") {
                        patchDraft({
                          home_volume: undefined,
                          create_home_volume: true,
                          new_home_volume_size_gb: normalizedVolumeSizeGb(
                            provider,
                            draft.new_home_volume_size_gb,
                          ),
                        });
                      } else {
                        patchDraft({
                          home_volume: value,
                          create_home_volume: false,
                        });
                      }
                    }}
                  />
                </Form.Item>
              )}
              {usePersistentHomeVolume && selectedVolume && (
                <VolumeFundingStatus volume={selectedVolume} />
              )}
              {volumeUnsupported && (
                <Alert
                  showIcon
                  type="warning"
                  title={SPONSORED_VOLUME_UNSUPPORTED}
                />
              )}
              {usePersistentHomeVolume &&
                draft.create_home_volume &&
                draft.funding_source && (
                  <>
                    <VolumeRetentionNotice />
                    <Form.Item
                      name="accept_course_retention"
                      valuePropName="checked"
                      rules={[
                        {
                          validator: (_, value) =>
                            value
                              ? Promise.resolve()
                              : Promise.reject(
                                  Error(
                                    "Accept the home volume retention policy.",
                                  ),
                                ),
                        },
                      ]}
                    >
                      <Checkbox>
                        I accept this home volume's independent course-funded
                        retention and deletion policy.
                      </Checkbox>
                    </Form.Item>
                  </>
                )}
              {usePersistentHomeVolume && draft.create_home_volume && (
                <>
                  <Flex gap={12} wrap>
                    <Form.Item
                      name="new_home_volume_name"
                      label="New home volume name"
                      required={false}
                      rules={[
                        { required: true },
                        {
                          pattern: /^[a-z][a-z0-9-]{0,31}$/,
                          message:
                            "Use at most 32 lowercase letters, digits, or hyphens.",
                        },
                      ]}
                      style={{ flex: "1 1 260px" }}
                    >
                      <Input />
                    </Form.Item>
                    <Form.Item
                      name="new_home_volume_size_gb"
                      label="Size (GB)"
                      required={false}
                      rules={volumeSizeRules(provider)}
                      style={{ flex: "1 1 160px" }}
                    >
                      <InputNumber
                        {...volumeSizeInput(provider)}
                        max={catalog.limits.max_volume_gb}
                        precision={0}
                        style={{ width: "100%" }}
                      />
                    </Form.Item>
                  </Flex>
                  <Space
                    direction="vertical"
                    size={2}
                    style={{ marginBottom: 16, marginTop: -8 }}
                  >
                    <Text>
                      {newVolumePrice
                        ? `New home volume: ${newVolumePrice.monthly_label}, billed while running and while stopped.`
                        : "New home volume pricing is unavailable"}
                    </Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      Created in {draft.zone ?? draft.region}, attached to this
                      VM, and kept if the VM is deleted.
                    </Text>
                    {volumeIncrementNote(provider) && (
                      <Text strong style={{ fontSize: 12 }}>
                        {volumeIncrementNote(provider)}
                      </Text>
                    )}
                    {volumeResizeNote(provider) && (
                      <Text strong style={{ fontSize: 12 }}>
                        {volumeResizeNote(provider)}
                      </Text>
                    )}
                  </Space>
                </>
              )}
            </div>
          </>
        )}
        {!recommendationMode && <VmFormSection title="Access and auto-stop" />}
        {!recommendationMode && (
          <Form.Item name="connected_project_ids" label="Connected projects">
            <ConnectedProjectsSelect
              projects={connectedProjects}
              disabled={saving}
              onUserChange={() => {
                connectedProjectsSelectionHandled.current = true;
              }}
            />
          </Form.Item>
        )}
        {!recommendationMode && (
          <Form.Item name="stop_after_minutes" style={{ marginBottom: 8 }}>
            <VmStopAfter />
          </Form.Item>
        )}
        {recommendationMode && priceSummary}
        <Collapse
          ghost
          items={[
            {
              key: "advanced",
              label: "Advanced options",
              forceRender: true,
              children: (
                <>
                  <Title level={5}>
                    {recommendationMode ? "Pricing" : "Pricing and lifetime"}
                  </Title>
                  <Flex gap={12} wrap>
                    {/* a capacity picker chooses the pricing model itself */}
                    {providerUi.placementPicker === "fields" &&
                      providerUi.capabilities.supportsSpot && (
                        <Form.Item
                          name="pricing_model"
                          label="Pricing model"
                          style={{ flex: "1 1 320px" }}
                        >
                          <Radio.Group
                            optionType="button"
                            buttonStyle="solid"
                            onChange={(event) => {
                              const pricing_model = event.target.value;
                              patchDraft({
                                pricing_model,
                                allow_on_demand_fallback:
                                  pricing_model === "spot",
                              });
                            }}
                          >
                            <Radio.Button value="spot">
                              Spot · lower cost
                            </Radio.Button>
                            <Radio.Button value="on_demand">
                              Standard
                            </Radio.Button>
                          </Radio.Group>
                        </Form.Item>
                      )}
                    {!recommendationMode && (
                      <Form.Item
                        name="ttl_minutes"
                        label="Optional deletion deadline"
                        extra="Deletion is separate from scheduled stop. Retained disks remain billable after stopping."
                        style={{ flex: "1 1 260px" }}
                      >
                        <Select
                          allowClear
                          placeholder="No deadline"
                          options={[
                            { value: 30, label: "30 minutes" },
                            { value: 60, label: "1 hour" },
                            { value: 240, label: "4 hours" },
                            { value: 480, label: "8 hours" },
                            { value: 1440, label: "1 day" },
                          ].filter(
                            ({ value }) =>
                              value <= catalog.limits.max_ttl_minutes,
                          )}
                        />
                      </Form.Item>
                    )}
                  </Flex>
                  {!recommendationMode && draft.pricing_model === "spot" && (
                    <Form.Item
                      name="allow_on_demand_fallback"
                      valuePropName="checked"
                    >
                      <Checkbox>
                        Automatically restart interrupted Spot VMs. If Spot
                        remains unavailable, use Standard capacity for up to 24
                        hours and keep retrying Spot.
                      </Checkbox>
                    </Form.Item>
                  )}
                  {!recommendationMode && (
                    <>
                      <Divider />
                      <Title level={5}>SSH access</Title>
                      {project_id && (
                        <>
                          <Form.Item
                            name="configure_project_ssh"
                            valuePropName="checked"
                          >
                            <Checkbox disabled={!draft.use_project_ssh_key}>
                              Add a managed SSH alias to this project&apos;s{" "}
                              <Text code>~/.ssh/config</Text> when the VM is
                              ready
                            </Checkbox>
                          </Form.Item>
                          {projectSshPublicKey ? (
                            <Form.Item
                              name="use_project_ssh_key"
                              valuePropName="checked"
                            >
                              <Checkbox>
                                Add this project&apos;s SSH key from{" "}
                                <Text code>.ssh/id_ed25519.pub</Text>
                              </Checkbox>
                            </Form.Item>
                          ) : (
                            <Alert
                              showIcon
                              type="info"
                              title="This project does not have an SSH keypair yet."
                              description="Create an encrypted project SSH keypair, then use its public key for this VM. The project does not need to restart."
                              action={
                                <Button
                                  size="small"
                                  loading={saving}
                                  onClick={() => {
                                    setSshKeyError(undefined);
                                    void onGenerateProjectSshKey?.()
                                      .then((publicKey) => {
                                        if (publicKey) {
                                          patchDraft({
                                            use_project_ssh_key: true,
                                          });
                                        }
                                      })
                                      .catch((err) =>
                                        setSshKeyError(String(err)),
                                      );
                                  }}
                                >
                                  Create project SSH keypair
                                </Button>
                              }
                              style={{ marginBottom: 16 }}
                            />
                          )}
                        </>
                      )}
                      {sshKeyError && (
                        <Alert
                          showIcon
                          type="warning"
                          title="Unable to create project SSH keypair"
                          description={sshKeyError}
                          style={{ marginBottom: 16 }}
                        />
                      )}
                      <Form.Item
                        name="ssh_public_key"
                        label={
                          project_id && projectSshPublicKey
                            ? "Other SSH public key (optional)"
                            : "SSH public key (optional)"
                        }
                        extra={
                          draft.use_project_ssh_key
                            ? "Uncheck the project key above to select a different initial key."
                            : sshKeys.length
                              ? "Select an account key, or leave blank. The CoCalc CLI can authorize your local key later when you run cocalc vm ssh."
                              : "Leave blank to authorize your local key later with cocalc vm ssh, or paste a public key now."
                        }
                      >
                        {sshKeys.length ? (
                          <Select
                            allowClear
                            disabled={draft.use_project_ssh_key}
                            options={sshKeys}
                            placeholder="No initial key"
                          />
                        ) : (
                          <Input.TextArea
                            autoSize={{ minRows: 2, maxRows: 4 }}
                            disabled={draft.use_project_ssh_key}
                          />
                        )}
                      </Form.Item>
                      <Divider />
                      <Text strong>Equivalent CLI command</Text>
                      <Paragraph type="secondary" style={{ margin: "4px 0 0" }}>
                        The command reproduces the form exactly, including an
                        initial SSH key or an explicitly keyless VM.
                      </Paragraph>
                      {volumeUnsupported || vmCreateCliProblem(draft) ? (
                        <Alert
                          type="warning"
                          title={
                            volumeUnsupported
                              ? SPONSORED_VOLUME_UNSUPPORTED
                              : vmCreateCliProblem(draft)
                          }
                        />
                      ) : (
                        <CopyToClipBoard
                          value={vmCreateCli({
                            api,
                            project_id: creationProjectId,
                            values: withResolvedSshKey(draft as VmDraft),
                          })}
                          {...COPYABLE_PROPS}
                        />
                      )}
                    </>
                  )}
                </>
              ),
            },
          ]}
        />
      </Form>
    </Modal>
  );
}

export function VolumeCreateModal({
  open,
  project_id,
  catalog,
  saving,
  onCancel,
  onCreate,
}: {
  open: boolean;
  project_id?: string;
  catalog: ComputeCatalog;
  saving: boolean;
  onCancel: () => void;
  onCreate: (values: VolumeDraft) => Promise<void>;
}) {
  const [form] = Form.useForm<VolumeDraft>();
  // a provider with persistent volumes, known to this page
  const initialProvider = defaultComputeVmProvider(
    catalog,
    (ui) => ui.capabilities.supportsPersistentVolumes,
  );
  const initial = {
    name: "home-data",
    funding_source: undefined,
    accept_course_retention: false,
    provider: initialProvider,
    funding_mode: catalog.default_funding_mode,
    ...defaultComputeVmLocation(catalog, initialProvider),
    size_gb: normalizedVolumeSizeGb(initialProvider, 50),
  };
  const [draft, setDraft] = useState<Partial<VolumeDraft>>(initial);
  const [fundingUnavailable, setFundingUnavailable] = useState(false);
  const fundingProblem =
    draft.funding_source && catalog.sponsored_home_volumes !== true
      ? SPONSORED_VOLUME_UNSUPPORTED
      : volumeCreateCliProblem(draft);
  const pricingSettings = useHostPricingSettings();
  const api = globalThis.location?.origin ?? "https://cocalc.ai";
  const provider = draft.provider ?? initial.provider;
  const providerUi = getComputeVmProviderUi(provider);
  const hostCatalog = providerCatalog(catalog, provider);
  const region = draft.region ?? regionFromZone(draft.zone ?? initial.zone);
  const placementSelection: ProviderSelection = {
    region,
    zone: draft.zone,
  };
  const regionOptions = providerUi.regionOptions(
    hostCatalog,
    placementSelection,
  );
  const zoneOptions = providerUi.zoneOptions(hostCatalog, placementSelection);
  const volumeEstimate = providerUi.persistentDiskPriceEstimate(
    hostCatalog,
    {
      ...placementSelection,
      disk_gb: effectiveVolumeSizeGb(provider, draft.size_gb),
    },
    pricingSettings,
  );
  const diskEstimate = volumeEstimate?.line_items.find(
    (item) => item.key === "disk",
  );

  const patchDraft = (patch: Partial<VolumeDraft>) => {
    form.setFieldsValue(patch);
    setDraft((current) => ({ ...current, ...patch }));
  };

  useEffect(() => {
    if (!open) return;
    form.setFieldsValue(initial);
    setDraft(initial);
  }, [form, open]);

  return (
    <Modal
      open={open}
      title="Create persistent home volume"
      okText="Create volume"
      confirmLoading={saving}
      okButtonProps={{
        disabled: !diskEstimate || fundingUnavailable || !!fundingProblem,
      }}
      onCancel={onCancel}
      onOk={() =>
        void form.validateFields().then(onCreate, ignoreValidationErrors)
      }
      width={650}
    >
      <Form<VolumeDraft>
        form={form}
        layout="vertical"
        initialValues={initial}
        onValuesChange={(_, values) => setDraft(values)}
      >
        <Flex gap={12} wrap>
          <Form.Item
            name="name"
            label="Name"
            rules={[{ required: true }, { pattern: /^[a-z][a-z0-9-]{0,31}$/ }]}
            style={{ flex: "1 1 180px" }}
          >
            <Input autoFocus />
          </Form.Item>
        </Flex>
        <Form.Item name="funding_source" label="Course funding">
          <ComputeFundingSelect
            disabled={saving}
            onChange={(funding_source) =>
              patchDraft({ funding_source, accept_course_retention: false })
            }
            onLaneChange={(funding_mode) => patchDraft({ funding_mode })}
            onUnavailable={setFundingUnavailable}
          />
        </Form.Item>
        {draft.funding_source && (
          <>
            <VolumeRetentionNotice />
            <Form.Item
              name="accept_course_retention"
              valuePropName="checked"
              rules={[
                {
                  validator: (_, value) =>
                    value
                      ? Promise.resolve()
                      : Promise.reject(
                          Error("Accept the home volume retention policy."),
                        ),
                },
              ]}
            >
              <Checkbox>
                I accept this home volume's independent course-funded retention
                and deletion policy.
              </Checkbox>
            </Form.Item>
          </>
        )}
        <Flex gap={12} wrap>
          <Form.Item
            name="funding_mode"
            hidden={!!draft.funding_source}
            label="Funding"
            rules={[{ required: true }]}
            style={{ flex: "1 1 260px" }}
          >
            <Select
              options={catalog.funding_modes.map((mode) => ({
                value: mode.value,
                label: mode.label,
                disabled: !mode.allowed,
                title: mode.reason,
              }))}
            />
          </Form.Item>
          <Form.Item
            name="provider"
            label="Cloud provider"
            rules={[{ required: true }]}
            style={{ flex: "1 1 220px" }}
          >
            <Select
              options={catalog.providers
                .filter(
                  (value) =>
                    findComputeVmProviderUi(value)?.capabilities
                      .supportsPersistentVolumes === true,
                )
                .map((value) => ({
                  value,
                  label: computeVmProviderLabel(value),
                }))}
              onChange={(nextProvider: ManagedComputeProviderId) => {
                patchDraft({
                  provider: nextProvider,
                  ...defaultComputeVmLocation(catalog, nextProvider),
                  size_gb: normalizedVolumeSizeGb(nextProvider, draft.size_gb),
                });
              }}
            />
          </Form.Item>
        </Flex>
        <Flex gap={12} wrap>
          <Form.Item
            name="region"
            label="Region"
            rules={[{ required: true }]}
            style={{ flex: "1 1 220px" }}
          >
            <HostOptionsSelect
              value={region}
              options={regionOptions}
              disabled={!regionOptions.length}
              placeholder={
                regionOptions.length
                  ? "Select a region"
                  : "No regions available"
              }
              onChange={(nextRegion) => {
                const nextSelection = {
                  ...placementSelection,
                  region: nextRegion,
                  zone: undefined,
                };
                const zone = providerUi.zoneOptions(
                  hostCatalog,
                  nextSelection,
                )[0]?.value;
                patchDraft({ region: nextRegion, zone });
              }}
            />
          </Form.Item>
          <Form.Item
            name="zone"
            label="Zone"
            rules={[{ required: providerUi.capabilities.supportsZones }]}
            style={{ flex: "1 1 220px" }}
          >
            {!findManagedComputeProviderCapabilities(provider)
              ?.supportsZones ? (
              <Input disabled placeholder="Provider-managed location" />
            ) : zoneOptions.length ? (
              <HostOptionsSelect options={zoneOptions} />
            ) : (
              <Input />
            )}
          </Form.Item>
          <Form.Item
            name="size_gb"
            label="Size (GB)"
            rules={volumeSizeRules(provider)}
            style={{ flex: "1 1 120px" }}
          >
            <InputNumber
              {...volumeSizeInput(provider)}
              max={catalog.limits.max_volume_gb}
              precision={0}
            />
          </Form.Item>
        </Flex>
      </Form>
      <Alert
        showIcon
        type="info"
        title={
          diskEstimate
            ? `${providerUi.persistentVolumeLabel}: ${diskEstimate.monthly_label} (${(diskEstimate.usd_per_month / Number(effectiveVolumeSizeGb(provider, draft.size_gb) ?? 1)).toLocaleString(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 3, maximumFractionDigits: 3 })}/GB/month)`
            : "Persistent SSD pricing is unavailable for this region"
        }
        description={
          <Space direction="vertical" size={2}>
            <span>
              The volume and VM must use the same provider and location. Volumes
              are retained when VMs are deleted. They can grow online but cannot
              shrink. The estimate includes the site surcharge.
            </span>
            {volumeIncrementNote(provider) && (
              <Text strong>{volumeIncrementNote(provider)}</Text>
            )}
            {volumeResizeNote(provider) && (
              <Text strong>{volumeResizeNote(provider)}</Text>
            )}
          </Space>
        }
      />
      <Divider />
      <Text strong>Equivalent CLI command</Text>
      {fundingProblem ? (
        <Alert type="info" title={fundingProblem} />
      ) : (
        <CopyToClipBoard
          value={volumeCreateCli({ api, project_id, values: draft })}
          {...COPYABLE_PROPS}
        />
      )}
    </Modal>
  );
}

/** The Enlarge action of a volume: disabled, with the reason, for a
 * provider this page doesn't know or whose volumes can't be enlarged. */
export function VolumeEnlargeButton({
  volume,
  onClick,
}: {
  volume: ComputeVolume;
  onClick: () => void;
}) {
  const unknown = findComputeVmProviderUi(volume.provider) == null;
  const noResize = volumeResizeNote(volume.provider);
  const reason = unknown ? UNKNOWN_PROVIDER_ACTION_REASON : noResize;
  const button = (
    <Button
      size="small"
      disabled={
        volume.state !== "ready" ||
        volumeFundingUnavailable(volume) ||
        unknown ||
        noResize != null
      }
      aria-label={reason ? `Enlarge ${volume.name}: ${reason}` : undefined}
      onClick={onClick}
    >
      Enlarge
    </Button>
  );
  if (!reason) return button;
  // a disabled button gets no pointer events: the wrapper shows the reason
  return (
    <Tooltip title={reason}>
      <span style={{ display: "inline-block" }}>{button}</span>
    </Tooltip>
  );
}

export function VolumeResizeModal({
  volume,
  sponsoredHomeVolumes,
  maxSizeGb,
  saving,
  onCancel,
  onResize,
}: {
  volume?: ComputeVolume;
  sponsoredHomeVolumes?: boolean;
  maxSizeGb: number;
  saving: boolean;
  onCancel: () => void;
  onResize: (values: VolumeResizeDraft) => Promise<void>;
}) {
  const [form] = Form.useForm<VolumeResizeDraft>();
  const sizeGb = Form.useWatch("size_gb", form);
  const currentSizeGb = volume
    ? Math.max(volume.size_gb, volume.effective_size_gb)
    : 10;

  useEffect(() => {
    if (!volume) return;
    form.setFieldsValue({ size_gb: currentSizeGb });
  }, [currentSizeGb, form, volume]);

  const monthlyPrice =
    volume && Number.isFinite(Number(sizeGb))
      ? Number(sizeGb) * Number(volume.monthly_price_per_gb)
      : undefined;
  return (
    <Modal
      open={volume != null}
      title={volume ? "Enlarge " + volume.name : "Enlarge volume"}
      okText="Enlarge volume"
      confirmLoading={saving}
      okButtonProps={{
        disabled:
          !volume ||
          volumeFundingUnavailable(volume) ||
          (!!volumeCourseSource(volume) && sponsoredHomeVolumes !== true),
      }}
      onCancel={onCancel}
      onOk={() =>
        void form.validateFields().then(onResize, ignoreValidationErrors)
      }
    >
      {volume && <VolumeFundingStatus volume={volume} />}
      {volume &&
        volumeCourseSource(volume) &&
        sponsoredHomeVolumes !== true && (
          <Alert showIcon type="warning" title={SPONSORED_VOLUME_UNSUPPORTED} />
        )}
      <Form<VolumeResizeDraft> form={form} layout="vertical">
        <Form.Item
          name="size_gb"
          label="New size (GB)"
          extra={
            volume
              ? "Current size: " + currentSizeGb + " GB. Volumes cannot shrink."
              : undefined
          }
          rules={[
            { required: true },
            {
              validator: async (_, value) => {
                if (volume && Number(value) < currentSizeGb) {
                  throw new Error("The new size cannot be smaller.");
                }
              },
            },
            ...(volume ? volumeSizeRules(volume.provider).slice(1) : []),
          ]}
        >
          <InputNumber
            min={currentSizeGb}
            max={maxSizeGb}
            step={volume ? volumeSizeInput(volume.provider).step : 1}
            precision={0}
            style={{ width: "100%" }}
          />
        </Form.Item>
      </Form>
      <Alert
        showIcon
        type="info"
        title={
          monthlyPrice == null
            ? (findComputeVmProviderUi(volume?.provider)
                ?.persistentVolumeLabel ?? "Persistent volume")
            : "Estimated storage: $" + monthlyPrice.toFixed(2) + "/month"
        }
        description={
          <Space direction="vertical" size={2}>
            <span>
              {volume?.attached_vm_id
                ? "The block device grows online. The VM checks every 30 seconds and automatically grows the ext4 /home/user filesystem without a reboot."
                : "The enlarged capacity is available the next time this volume is attached."}
            </span>
            {volume && volumeIncrementNote(volume.provider) && (
              <Text strong>{volumeIncrementNote(volume.provider)}</Text>
            )}
          </Space>
        }
      />
    </Modal>
  );
}

function VmTtlModal({
  vm,
  saving,
  onCancel,
  onSave,
}: {
  vm?: ComputeVm;
  saving: boolean;
  onCancel: () => void;
  onSave: (values: TtlDraft) => Promise<void>;
}) {
  const [form] = Form.useForm<TtlDraft>();
  const [draft, setDraft] = useState<TtlDraft>({
    action: vm?.expires_at ? "extend" : "set",
    minutes: 60,
  });

  useEffect(() => {
    if (!vm) return;
    const initial: TtlDraft = {
      action: vm.expires_at ? "extend" : "set",
      minutes: 60,
    };
    form.setFieldsValue(initial);
    setDraft(initial);
  }, [form, vm]);

  const duration =
    draft.minutes % 60 === 0 ? `${draft.minutes / 60}h` : `${draft.minutes}m`;
  const command = vm
    ? draft.action === "clear"
      ? `cocalc vm ttl ${vm.name} --clear`
      : `cocalc vm ttl ${vm.name} --${draft.action} ${duration}`
    : "";

  return (
    <Modal
      open={vm != null}
      title={vm ? `Deletion deadline for ${vm.name}` : "Deletion deadline"}
      okText="Save deadline"
      confirmLoading={saving}
      onCancel={onCancel}
      onOk={() =>
        void form.validateFields().then(onSave, ignoreValidationErrors)
      }
    >
      <Alert
        showIcon
        type={vm?.expires_at ? "warning" : "info"}
        title={
          vm?.expires_at ? (
            <>
              This VM and its boot disk will be deleted{" "}
              <TimeAgo date={new Date(vm.expires_at)} click_to_toggle={false} />
              .
            </>
          ) : (
            "This VM has no automatic deletion deadline."
          )
        }
        description={
          vm?.expires_at
            ? "A separate persistent home volume is retained."
            : "It runs until you stop or delete it, or membership funding becomes unavailable."
        }
        style={{ marginBottom: 16 }}
      />
      <Form<TtlDraft>
        form={form}
        layout="vertical"
        onValuesChange={(_, values) => setDraft(values)}
      >
        <Form.Item name="action" label="Change">
          <Select
            options={[
              { value: "set", label: "Set deadline from now" },
              ...(vm?.expires_at
                ? [{ value: "extend", label: "Extend current deadline" }]
                : []),
              { value: "clear", label: "Remove deadline" },
            ]}
          />
        </Form.Item>
        {draft.action !== "clear" && (
          <Form.Item
            name="minutes"
            label="Duration"
            rules={[{ required: true }]}
          >
            <Select
              options={[
                { value: 30, label: "30 minutes" },
                { value: 60, label: "1 hour" },
                { value: 240, label: "4 hours" },
                { value: 480, label: "8 hours" },
                { value: 1440, label: "1 day" },
              ]}
            />
          </Form.Item>
        )}
      </Form>
      <Alert
        showIcon
        type="info"
        title="Membership spending limits remain enforced when no deletion deadline is set."
      />
      <CopyToClipBoard value={command} {...COPYABLE_PROPS} />
    </Modal>
  );
}

// a provider, a region and a machine in one option value (machine names
// repeat across regions and providers); a tab never appears in any of them
// The platform is part of a machine's identity where the provider reuses a
// machine name across platforms (Nebius presets); empty elsewhere.
function providerRegionMachineValue(
  provider: ManagedComputeProviderId,
  region: string,
  machine: string,
  platform = "",
): string {
  return `${provider}\t${region}\t${machine}\t${platform}`;
}

function parseProviderRegionMachineValue(value: string): {
  provider: ManagedComputeProviderId;
  region: string;
  machine: string;
  platform: string;
} {
  const [provider, region, machine, platform = ""] = value.split("\t");
  return {
    provider: provider as ManagedComputeProviderId,
    region,
    machine,
    platform,
  };
}

/** The provider platform of a machine option, if it names one. */
function optionPlatform(option: HostFieldOption): string {
  const platform = (option.meta as any)?.platform;
  return typeof platform === "string" ? platform : "";
}

export function VmMachineTypeModal({
  vm,
  catalog,
  saving,
  error,
  onCancel,
  onSave,
  okText = "Change machine type",
}: {
  /** the OK button's label (e.g. "Change and start") */
  okText?: string;
  vm?: ComputeVm;
  catalog: ComputeCatalog;
  saving: boolean;
  error?: string;
  onCancel: () => void;
  onSave: (
    machineType: string,
    region?: string,
    provider?: ManagedComputeProviderId,
    platform?: string,
  ) => Promise<void>;
}) {
  const [machineType, setMachineType] = useState<string>();
  // the machine's platform, where a machine name is offered on several
  const [platform, setPlatform] = useState<string>("");
  // a cloud /home VM may also move to another region, or provider
  const [region, setRegion] = useState<string>();
  const [provider, setProvider] = useState<ManagedComputeProviderId>();
  // list GPU or CPU-only machines, starting with the VM's own kind
  const [kind, setKind] = useState<"gpu" | "cpu">("gpu");
  const pricingSettings = useHostPricingSettings();

  useEffect(() => {
    setMachineType(vm?.machine_type);
    setPlatform(`${vm?.provider_spec?.platform ?? ""}`);
    setRegion(vm?.region);
    setProvider(vm?.provider);
    setKind(Number(vm?.gpu_count) > 0 ? "gpu" : "cpu");
  }, [vm]);

  if (!vm) return null;
  const vmProviderUi = findComputeVmProviderUi(vm.provider);
  if (vmProviderUi == null) {
    return (
      <Modal
        open
        title={`Change machine type for ${vm.name}`}
        footer={null}
        onCancel={onCancel}
      >
        <Alert showIcon type="warning" title={UNKNOWN_PROVIDER_ACTION_REASON} />
      </Modal>
    );
  }
  // a stopped cloud /home VM keeps no boot disk on any provider (Nebius
  // included): nothing of it is tied to a location, so any region
  const keepsBootDisk =
    findEffectiveVmCapabilities(vm)?.stoppedVmKeepsBootDisk ??
    vmProviderUi.capabilities.stoppedVmKeepsBootDisk;
  const anyRegion =
    vmHasCloudHome(vm) &&
    !keepsBootDisk &&
    !!catalog.cloud_home_providers?.includes(vm.provider);
  // ...nor to a provider: any provider with cloud /home here (its own first)
  const anyProviders: ManagedComputeProviderId[] = anyRegion
    ? [
        vm.provider,
        ...(catalog.cloud_home_providers ?? []).filter(
          (p) =>
            p !== vm.provider &&
            findComputeVmProviderUi(p) != null &&
            providerCatalog(catalog, p) != null,
        ),
      ]
    : [vm.provider];
  const anyProvider = anyProviders.length > 1;
  const chosenProvider = anyProvider ? (provider ?? vm.provider) : vm.provider;
  const providerUi = findComputeVmProviderUi(chosenProvider) ?? vmProviderUi;
  const hostCatalog = providerCatalog(catalog, chosenProvider);
  const chosenRegion = anyRegion ? (region ?? vm.region) : vm.region;
  const sameLocation =
    chosenProvider === vm.provider && chosenRegion === vm.region;
  const selection: ProviderSelection = {
    operating_system: vm.operating_system,
    architecture: vm.architecture,
    region: chosenRegion,
    zone: sameLocation ? (vm.zone ?? undefined) : undefined,
    machine_type: machineType,
    gpu_type: vm.gpu_type ?? undefined,
    pricing_model: vm.desired_pricing_model,
    storage_mode: "persistent",
    disk_type: providerUi.capabilities.defaultVolumeDiskType,
    disk_gb: vm.boot_disk_gb,
    funding_mode: vm.funding_mode,
    price_display: "hourly",
    pricing_settings: pricingSettings,
  };
  // an option's location: the region, after the provider when there are
  // several
  const locationLabel = (p: ManagedComputeProviderId, r: string) =>
    anyProvider ? `${findComputeVmProviderUi(p)?.label ?? p} ${r}` : r;
  // in any region: each option is a provider, a region and a machine
  // (names repeat across regions and providers)
  const allMachineOptions =
    sortMachineTypeOptions(
      anyRegion
        ? anyProviders.flatMap((p) => {
            const ui = findComputeVmProviderUi(p);
            const pCatalog = providerCatalog(catalog, p);
            if (ui == null) return [];
            return ui.regionOptions(pCatalog, {}).flatMap(({ value: r }) =>
              ui
                .machineChangeOptions(
                  pCatalog,
                  {
                    ...selection,
                    region: r,
                    zone: undefined,
                    disk_type: ui.capabilities.defaultVolumeDiskType,
                  },
                  vm,
                )
                .map((option) => ({
                  ...option,
                  value: providerRegionMachineValue(
                    p,
                    r,
                    option.value,
                    optionPlatform(option),
                  ),
                  label: `${locationLabel(p, r)}: ${option.label}`,
                  mainLabel:
                    option.mainLabel == null
                      ? undefined
                      : `${locationLabel(p, r)}: ${option.mainLabel}`,
                })),
            );
          })
        : providerUi.machineChangeOptions(hostCatalog, selection, vm),
      "price",
    ) ?? [];
  const selectedValue = anyRegion
    ? machineType &&
      providerRegionMachineValue(
        chosenProvider,
        chosenRegion,
        machineType,
        platform,
      )
    : machineType;
  // the VM's current machine may no longer be offered (e.g. a provider
  // quota has no room for it now): show it as such, not as a raw value, nor
  // hidden
  if (
    selectedValue &&
    machineType === vm.machine_type &&
    sameLocation &&
    !allMachineOptions.some((o) => o.value === selectedValue)
  ) {
    const name = anyRegion
      ? `${locationLabel(vm.provider, vm.region)}: ${vm.machine_type}`
      : vm.machine_type;
    allMachineOptions.unshift({
      value: selectedValue,
      label: `${name} (current; not offered now)`,
      mainLabel: name,
      subLabel: "current machine; not offered now",
      meta: { compatible: false },
    } as HostFieldOption);
  }
  const optionGpuCount = (option: HostFieldOption): number | undefined => {
    const count = (option.meta as any)?.machine?.gpu_count;
    return count == null ? undefined : Number(count);
  };
  // offer the GPU/CPU choice only where both kinds are offered
  const showKind =
    allMachineOptions.some((o) => (optionGpuCount(o) ?? 0) > 0) &&
    allMachineOptions.some((o) => optionGpuCount(o) === 0);
  const machineOptions = showKind
    ? allMachineOptions.filter(
        (o) =>
          o.value === selectedValue ||
          (optionGpuCount(o) ?? 0) > 0 === (kind === "gpu"),
      )
    : allMachineOptions;
  // GPU machines: the same picker as the create dialog (GPU memory,
  // location, startup and price), offering only what this VM may change to
  // (the options above: same provider and region unless /home is in the
  // cloud, compatible machines). Its value is the option's value.
  const allowedValues = new Set(allMachineOptions.map((o) => o.value));
  const pickerOffers: GpuOffer[] = gpuOffers(catalog).flatMap((offer) => {
    if (!anyProviders.includes(offer.provider)) return [];
    if (!anyRegion && offer.region !== vm.region) return [];
    const candidates = anyRegion
      ? [
          providerRegionMachineValue(
            offer.provider,
            offer.region,
            offer.machineType,
            offer.platform ?? "",
          ),
          providerRegionMachineValue(
            offer.provider,
            offer.region,
            offer.machineType,
          ),
        ]
      : [offer.machineType];
    const value = candidates.find((v) => allowedValues.has(v));
    return value == null ? [] : [{ ...offer, key: value }];
  });
  const gpuListed = showKind
    ? kind === "gpu"
    : allMachineOptions.some((o) => (optionGpuCount(o) ?? 0) > 0);
  const usePicker = gpuListed && pickerOffers.length > 0;
  const currentNotOffered =
    usePicker &&
    sameLocation &&
    machineType === vm.machine_type &&
    !pickerOffers.some((o) => o.key === selectedValue);
  const chooseValue = (value: string) => {
    if (!anyRegion) return setMachineType(value);
    const {
      provider: p,
      region: r,
      machine,
      platform: chosenPlatform,
    } = parseProviderRegionMachineValue(value);
    setProvider(p);
    setRegion(r);
    setMachineType(machine);
    setPlatform(chosenPlatform);
  };
  const stopFirst = vm.state !== "stopped" || vm.desired_state !== "stopped";
  // priced on the chosen machine's platform, as in the Start dialog: a
  // preset name can be offered on several platforms at different prices
  // (the VM's own platform only while its own machine stays chosen)
  const pricedPlatform =
    anyRegion || machineType === vm.machine_type ? platform : "";
  const priceSelection: ProviderSelection = {
    ...selection,
    provider_platform: pricedPlatform || undefined,
  };
  const vmHostProvider = hostProviderForVm(chosenProvider);
  // the provider's own estimate first (Hyperstack has no host provider), as
  // in the create dialog
  const estimate = !machineType
    ? undefined
    : (providerUi.machinePriceEstimate?.(
        hostCatalog,
        priceSelection,
        pricingSettings,
      ) ??
      (vmHostProvider
        ? getProviderPriceEstimate(
            vmHostProvider,
            hostCatalog,
            priceSelection,
            pricingSettings,
          )
        : undefined));

  return (
    <Modal
      open
      width={usePicker ? "min(1120px, 96vw)" : 720}
      title={`Change machine type for ${vm.name}`}
      okText={okText}
      confirmLoading={saving}
      okButtonProps={{
        disabled:
          stopFirst ||
          !machineType ||
          (machineType === vm.machine_type &&
            sameLocation &&
            platform === `${vm.provider_spec?.platform ?? ""}`) ||
          !estimate,
      }}
      onCancel={onCancel}
      onOk={() => {
        if (!machineType) return;
        // the platform where the chosen machine names one (a Nebius preset
        // can be offered on several)
        if (anyRegion && platform) {
          void onSave(
            machineType,
            chosenRegion !== vm.region ? chosenRegion : undefined,
            chosenProvider !== vm.provider ? chosenProvider : undefined,
            platform,
          );
          return;
        }
        // the region and provider only when they change
        void (chosenProvider !== vm.provider
          ? onSave(
              machineType,
              chosenRegion !== vm.region ? chosenRegion : undefined,
              chosenProvider,
            )
          : chosenRegion !== vm.region
            ? onSave(machineType, chosenRegion)
            : onSave(machineType));
      }}
    >
      <Alert
        showIcon
        type="info"
        title={
          anyRegion
            ? `Any ${anyProviders
                .map((p) => findComputeVmProviderUi(p)?.label ?? p)
                .join(" or ")} machine, in any region`
            : `This VM remains in ${vm.zone ?? vm.region}`
        }
        description={
          keepsBootDisk
            ? "The persistent boot disk contains the VM's data and is tied to this location. Changing location requires a separate disk-migration workflow."
            : vmHasTemporaryHome(vm)
              ? "It has a temporary /home: the next start creates a new server of the chosen type with a fresh system disk and an empty /home."
              : vmHasCloudHome(vm) && anyProvider
                ? "Its /home is in cloud storage, so nothing ties it to a location or provider: the next start creates a new server of the chosen type, with the chosen provider in its region, and restores /home onto it."
                : vmHasCloudHome(vm)
                  ? "Its /home is in cloud storage, so nothing ties it to a location: the next start creates a new server of the chosen type, in its region, and restores /home onto it."
                  : "Its /home volume is tied to this location. The next start creates a new server of the chosen type with a fresh system disk and attaches /home."
        }
        style={{ marginBottom: 16 }}
      />
      {stopFirst && (
        <Alert
          showIcon
          type="warning"
          title={`Stop ${vm.name} first to change its machine type.`}
          style={{ marginBottom: 16 }}
        />
      )}
      <Flex align="center" justify="space-between" gap={12}>
        <Text strong>Machine</Text>
        {showKind && (
          <Radio.Group
            size="small"
            optionType="button"
            buttonStyle="solid"
            aria-label="Machine kind"
            value={kind}
            onChange={(event) => setKind(event.target.value)}
            options={[
              { value: "gpu", label: "GPU" },
              { value: "cpu", label: "CPU" },
            ]}
          />
        )}
      </Flex>
      <div style={{ marginBottom: 16, marginTop: 6 }}>
        {usePicker ? (
          <>
            {currentNotOffered && (
              <Text type="secondary" style={{ display: "block" }}>
                Now:{" "}
                {anyRegion
                  ? `${locationLabel(vm.provider, vm.region)}: ${vm.machine_type}`
                  : vm.machine_type}{" "}
                (not offered at the moment). Choose a machine below.
              </Text>
            )}
            <GpuOfferPicker
              offers={pickerOffers}
              value={selectedValue}
              disabled={stopFirst}
              onChange={(offer) => chooseValue(offer.key)}
            />
          </>
        ) : (
          <HostOptionsSelect
            aria-label="Machine"
            options={machineOptions}
            value={selectedValue}
            onChange={(value: string) => chooseValue(value)}
            disabled={stopFirst}
            style={{ width: "100%" }}
          />
        )}
      </div>
      {providerUi.CapacityNotice && machineType && (
        <providerUi.CapacityNotice
          catalog={hostCatalog}
          selection={priceSelection}
          style={{ marginBottom: 16 }}
        />
      )}
      {estimate && (
        <HostPriceBreakdown
          estimate={estimate}
          title={`${pricingLabel(vm.desired_pricing_model)} running cost after change`}
        />
      )}
      {vmHasCloudHome(vm) && (
        <Text type="secondary" style={{ display: "block", marginTop: 12 }}>
          {CLOUD_HOME_BOOT_DISK_NOTE}
        </Text>
      )}
      {vm.operating_system === "windows" && (
        <Alert
          showIcon
          type="info"
          title="The Windows Server license is charged only while this VM is running."
          style={{ marginTop: 12 }}
        />
      )}
      {error && (
        <Alert
          showIcon
          type="error"
          title="Unable to change machine type"
          description={error}
          style={{ marginTop: 12 }}
        />
      )}
    </Modal>
  );
}

export function VmStartModal({
  vm,
  catalog,
  onCancel,
  onStart,
}: {
  vm?: ComputeVm;
  catalog: ComputeCatalog;
  onCancel: () => void;
  onStart: (
    vm: ComputeVm,
    stopAfterMinutes: number | null,
    bootDiskGb?: number,
  ) => Promise<boolean>;
}) {
  const [starting, setStarting] = useState(false);
  const [stopAfterMinutes, setStopAfterMinutes] = useState<number | null>(null);
  const [bootDiskGb, setBootDiskGb] = useState<number | null>(null);
  const pricingSettings = useHostPricingSettings();

  useEffect(() => setStarting(false), [vm]);
  useEffect(() => setStopAfterMinutes(vm?.stop_after_minutes ?? null), [vm]);
  useEffect(() => setBootDiskGb(vm?.boot_disk_gb ?? null), [vm]);

  if (!vm) return null;
  const providerUi = findComputeVmProviderUi(vm.provider);
  const CapacityNotice = providerUi?.CapacityNotice;
  const hostCatalog = providerCatalog(catalog, vm.provider);
  const selection: ProviderSelection = {
    region: vm.region,
    machine_type: vm.machine_type,
    pricing_model: vm.desired_pricing_model,
  };
  // A stopped VM that gets a new boot disk at every start, of a size it
  // chooses (a cloud /home VM on Nebius), chooses that size at each start.
  const capabilities = findEffectiveVmCapabilities(vm);
  const chooseBootDisk =
    providerUi != null &&
    capabilities?.stoppedVmKeepsBootDisk === false &&
    !capabilities.bootDiskFixedByMachine &&
    vm.operating_system !== "windows" &&
    vm.state === "stopped";
  const minimumBootDiskGb = chooseBootDisk
    ? providerUi.minimumBootDiskGb(hostCatalog, {
        ...selection,
        provider_platform: vm.provider_spec?.platform,
      })
    : 0;
  const maximumBootDiskGb = catalog.limits.max_boot_disk_gb;
  const bootDiskValid =
    !chooseBootDisk ||
    (bootDiskGb != null &&
      Number.isInteger(bootDiskGb) &&
      bootDiskGb >= minimumBootDiskGb &&
      bootDiskGb <= maximumBootDiskGb);
  const priceSelection: ProviderSelection = {
    ...selection,
    operating_system: vm.operating_system,
    architecture: vm.architecture,
    provider_platform: vm.provider_spec?.platform,
    storage_mode: "persistent",
    disk_type: providerUi?.capabilities.defaultVolumeDiskType,
    disk_gb: bootDiskGb ?? vm.boot_disk_gb,
    funding_mode: vm.funding_mode,
    price_display: "hourly",
    pricing_settings: pricingSettings,
  };
  const hostProvider = hostProviderForVm(vm.provider);
  const estimate =
    chooseBootDisk && bootDiskValid
      ? (providerUi.machinePriceEstimate?.(
          hostCatalog,
          priceSelection,
          pricingSettings,
        ) ??
        (hostProvider
          ? getProviderPriceEstimate(
              hostProvider,
              hostCatalog,
              priceSelection,
              pricingSettings,
            )
          : undefined))
      : undefined;

  return (
    <Modal
      open
      title={`Start ${vm.name}?`}
      okText="Start VM"
      cancelText="Cancel"
      confirmLoading={starting}
      okButtonProps={{ disabled: !bootDiskValid }}
      onCancel={onCancel}
      onOk={async () => {
        setStarting(true);
        try {
          if (
            chooseBootDisk &&
            bootDiskGb != null &&
            bootDiskGb !== vm.boot_disk_gb
          ) {
            await onStart(vm, stopAfterMinutes, bootDiskGb);
          } else {
            await onStart(vm, stopAfterMinutes);
          }
        } finally {
          setStarting(false);
        }
      }}
    >
      <Space direction="vertical" size={16} style={{ width: "100%" }}>
        <Text>
          {vm.machine_type} · {vm.region} ·{" "}
          {pricingLabel(vm.desired_pricing_model)}
        </Text>
        {CapacityNotice && (
          <CapacityNotice catalog={hostCatalog} selection={selection} />
        )}
        <VmStopAfter value={stopAfterMinutes} onChange={setStopAfterMinutes} />
        {chooseBootDisk && (
          <div>
            <label htmlFor="vm-start-boot-disk-gb">
              <Text strong>Boot disk (GB)</Text>
            </label>
            <div style={{ marginTop: 6 }}>
              <InputNumber
                id="vm-start-boot-disk-gb"
                aria-invalid={!bootDiskValid}
                aria-describedby="vm-start-boot-disk-gb-help"
                min={minimumBootDiskGb}
                max={maximumBootDiskGb}
                precision={0}
                value={bootDiskGb}
                onChange={(value) =>
                  setBootDiskGb(value == null ? null : Number(value))
                }
              />
            </div>
            <Text
              id="vm-start-boot-disk-gb-help"
              type={bootDiskValid ? "secondary" : "danger"}
              style={{ display: "block", marginTop: 6, fontSize: 12 }}
            >
              {bootDiskValid
                ? `Each start creates a new boot disk, billed only while the VM runs. ${CLOUD_HOME_BOOT_DISK_NOTE}`
                : `Enter a whole number from ${minimumBootDiskGb} to ${maximumBootDiskGb} GB.`}
            </Text>
          </div>
        )}
        {estimate && (
          <HostPriceBreakdown
            estimate={estimate}
            title={`${pricingLabel(vm.desired_pricing_model)} running cost, boot disk included`}
            compact
          />
        )}
        <Text type="secondary">
          To choose a different machine or pricing model, cancel and use the
          Manage menu while this VM is stopped.
        </Text>
      </Space>
    </Modal>
  );
}

function VmStopScheduleModal({
  vm,
  onCancel,
  onSave,
}: {
  vm?: ComputeVm;
  onCancel: () => void;
  onSave: (vm: ComputeVm, stopAfterMinutes: number | null) => Promise<boolean>;
}) {
  const [saving, setSaving] = useState(false);
  const [stopAfterMinutes, setStopAfterMinutes] = useState<number | null>(null);

  useEffect(() => setSaving(false), [vm]);
  useEffect(() => setStopAfterMinutes(vm?.stop_after_minutes ?? null), [vm]);
  if (!vm) return null;
  return (
    <Modal
      open
      title={`Shutdown timer for ${vm.name}`}
      okText="Save timer"
      cancelText="Cancel"
      confirmLoading={saving}
      onCancel={onCancel}
      onOk={async () => {
        setSaving(true);
        try {
          await onSave(vm, stopAfterMinutes);
        } finally {
          setSaving(false);
        }
      }}
    >
      <VmStopAfter value={stopAfterMinutes} onChange={setStopAfterMinutes} />
    </Modal>
  );
}

export function VmDetailsModal({
  open,
  vm,
  homeVolume,
  accountId,
  onClose,
}: {
  open: boolean;
  vm?: ComputeVm;
  homeVolume?: ComputeVolume;
  accountId?: string;
  onClose: () => void;
}) {
  if (!vm) return null;
  const machineLabel = vm.gpu_type
    ? `${vm.gpu_count}x ${vm.gpu_type}`
    : vm.machine_type;
  return (
    <Modal
      open={open}
      modalRender={(node) => (
        <KeyboardBoundary boundary="vm-details">{node}</KeyboardBoundary>
      )}
      destroyOnHidden
      title={
        <Flex wrap align="center" gap={8} style={{ paddingRight: 32 }}>
          <Icon name="server" />
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {vm.name}
          </span>
          <Tag>{vmDisplayState(vm)}</Tag>
        </Flex>
      }
      footer={<Button onClick={onClose}>Close</Button>}
      onCancel={onClose}
      width={760}
    >
      <Flex vertical gap={20} style={{ minWidth: 0 }}>
        <section aria-label="Machine configuration">
          <Text strong style={{ fontSize: 18 }}>
            {vm.cpu} vCPU · {vm.ram_gb} GB RAM
            {vm.gpu_type ? ` · ${machineLabel}` : ""}
          </Text>
          <div>
            <Text type="secondary">
              {computeVmProviderLabel(vm.provider)} · {vm.zone ?? vm.region}
            </Text>
          </div>
          <div style={{ marginTop: 8 }}>
            {vm.operating_system === "windows"
              ? "Windows Server 2022"
              : vm.operating_system_version || "Linux"}
            {" · "}
            {vm.boot_disk_gb} GB boot disk
          </div>
          <div>
            <Text strong>{hourlyPrice(vm)}</Text>
            {" · "}
            {pricingLabel(vm.effective_pricing_model)}
          </div>
        </section>
        <VmFundingStatus funding={vm.funding_status} />
        {vm.owner_account_id === accountId &&
          vm.funding_status?.funding_version && (
            <VmPersonalFunding
              key={vm.id}
              vmId={vm.id}
              fundingVersion={vm.funding_status.funding_version}
              homeVolumeIds={vm.home_volume_id ? [vm.home_volume_id] : []}
              api={webapp_client.conat_client.hub.compute}
            />
          )}
        <section aria-label="Connection and storage">
          <Text strong>Connection and storage</Text>
          <Descriptions
            column={1}
            size="small"
            styles={{
              label: { minWidth: 110 },
              content: { minWidth: 0, overflowWrap: "anywhere" },
            }}
          >
            <Descriptions.Item label="SSH hostname">
              {vm.public_hostname ? (
                <Text copyable style={{ overflowWrap: "anywhere" }}>
                  {vm.public_hostname}
                </Text>
              ) : (
                "Available when the VM is ready"
              )}
            </Descriptions.Item>
            <Descriptions.Item label="Home volume">
              <Space orientation="vertical" size={4}>
                {homeVolume
                  ? `${homeVolume.name} · ${homeVolume.effective_size_gb} GB`
                  : vm.home_volume_id
                    ? "Attached"
                    : "None"}
                {homeVolume && (
                  <VolumeFundingDetailsButton
                    volume={homeVolume}
                    label="Storage funding and retention"
                  />
                )}
              </Space>
            </Descriptions.Item>
          </Descriptions>
        </section>
        <details>
          <summary style={{ cursor: "pointer" }}>Technical details</summary>
          <Descriptions
            column={1}
            size="small"
            style={{ marginTop: 12 }}
            styles={{ content: { overflowWrap: "anywhere" } }}
          >
            <Descriptions.Item label="VM ID">
              <Text copyable={{ text: vm.id }} code>
                {vm.id}
              </Text>
            </Descriptions.Item>
            <Descriptions.Item label="Machine type">
              {vm.machine_type}
            </Descriptions.Item>
            <Descriptions.Item label="Architecture">
              {vm.architecture}
            </Descriptions.Item>
            <Descriptions.Item label="Created">
              <TimeAgo date={new Date(vm.created_at)} />
            </Descriptions.Item>
            <Descriptions.Item label="Updated">
              <TimeAgo date={new Date(vm.updated_at)} />
            </Descriptions.Item>
          </Descriptions>
        </details>
      </Flex>
    </Modal>
  );
}

export function VmAccessModal({
  vm,
  access,
  sshKeys,
  loadingKeys,
  saving,
  onClose,
  onGrant,
  onRevoke,
  onAddSshKey,
  onRevokeSshKey,
}: {
  vm?: ComputeVm;
  access: ComputeVmProjectAccess[];
  sshKeys: ComputeVmSshKey[];
  loadingKeys: boolean;
  saving: boolean;
  onClose: () => void;
  onGrant: (projectId: string) => Promise<void>;
  onRevoke: (projectId: string) => Promise<void>;
  onAddSshKey: (sshPublicKey: string) => Promise<boolean>;
  onRevokeSshKey: (sshPublicKey: string) => Promise<void>;
}) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>();
  const [sshPublicKey, setSshPublicKey] = useState("");
  const current = vm
    ? access.filter(({ vm_id }) => vm_id === vm.id)
    : ([] as ComputeVmProjectAccess[]);

  useEffect(() => {
    setSelectedProjectId(undefined);
    setSshPublicKey("");
  }, [vm?.id]);

  return (
    <Modal
      open={vm != null}
      title={vm ? `Access to ${vm.name}` : "VM access"}
      footer={<Button onClick={onClose}>Close</Button>}
      onCancel={onClose}
      width={680}
    >
      <Paragraph type="secondary">
        Granted projects can SSH to the VM via a managed{" "}
        <Text code>~/.ssh/config</Text> alias. The VM does not gain the ability
        to SSH to the project or direct access to any project files. VM
        lifecycle, configuration, billing, and deletion are controlled only by
        the account.
      </Paragraph>
      <Title level={5}>Projects with access</Title>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        {current.map((item) => (
          <Flex
            key={item.project_id}
            align="center"
            justify="space-between"
            gap={12}
            wrap
          >
            <Space orientation="vertical" size={0}>
              <ProjectTitle project_id={item.project_id} trunc={48} />
              <Text type="secondary" code>
                {item.project_id}
              </Text>
            </Space>
            <Space>
              <Tag
                color={
                  item.state === "ready"
                    ? "green"
                    : item.state === "degraded"
                      ? "red"
                      : "blue"
                }
              >
                {item.state}
              </Tag>
              <Popconfirm
                title={
                  item.revoked_at
                    ? "Retry removing this project's VM access?"
                    : "Remove this project's VM access?"
                }
                description="Its SSH key and managed SSH config entry will be removed during reconciliation."
                okText={item.revoked_at ? "Retry removal" : "Remove access"}
                okButtonProps={{ danger: true }}
                onConfirm={() => onRevoke(item.project_id)}
              >
                <Button danger disabled={saving} size="small">
                  {item.revoked_at ? "Retry" : "Remove"}
                </Button>
              </Popconfirm>
            </Space>
            {item.error && (
              <Alert
                showIcon
                type="warning"
                title="Access reconciliation needs attention"
                description={item.error}
                style={{ width: "100%" }}
              />
            )}
          </Flex>
        ))}
        {!current.length && (
          <Alert
            showIcon
            type="info"
            title="No projects have access to this VM."
          />
        )}
      </Space>
      <Divider />
      <Text strong>Grant another project access</Text>
      <SelectProject
        exclude={current.map(({ project_id }) => project_id)}
        fullCollaboratorOnly
        value={selectedProjectId}
        onChange={setSelectedProjectId}
        style={{ marginTop: 8 }}
      />
      <Button
        type="primary"
        disabled={!selectedProjectId}
        loading={saving}
        onClick={() => {
          if (selectedProjectId) void onGrant(selectedProjectId);
        }}
        style={{ marginTop: 12 }}
      >
        Grant SSH access
      </Button>
      <Divider />
      <Title level={5}>Public SSH keys</Title>
      <Paragraph type="secondary">
        These public keys can connect directly to the VM as{" "}
        <Text code>{vm?.ssh_user || "user"}</Text>. Private keys never leave
        their owners.
      </Paragraph>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        {sshKeys.map((key) => (
          <Flex
            key={key.fingerprint}
            align="center"
            justify="space-between"
            gap={12}
            wrap
          >
            <Space orientation="vertical" size={0} style={{ minWidth: 0 }}>
              <Text strong>{key.comment || key.key_type}</Text>
              <Text
                type="secondary"
                code
                copyable={{ text: key.ssh_public_key }}
              >
                {key.fingerprint}
              </Text>
            </Space>
            <Popconfirm
              title="Remove this SSH key?"
              description="Connections using its private key will no longer be authorized after provider reconciliation."
              okText="Remove key"
              okButtonProps={{ danger: true }}
              onConfirm={() => onRevokeSshKey(key.ssh_public_key)}
            >
              <Button danger disabled={saving} size="small">
                Remove
              </Button>
            </Popconfirm>
          </Flex>
        ))}
        {!loadingKeys && sshKeys.length === 0 && (
          <Alert
            showIcon
            type="info"
            title="No direct SSH keys are authorized."
          />
        )}
        {loadingKeys && <Text type="secondary">Loading SSH keys…</Text>}
      </Space>
      <Input.TextArea
        aria-label="Public SSH key"
        autoSize={{ minRows: 2, maxRows: 4 }}
        placeholder="ssh-ed25519 AAAA… name@example.com"
        value={sshPublicKey}
        onChange={(event) => setSshPublicKey(event.target.value)}
        style={{ marginTop: 16 }}
      />
      <Button
        type="primary"
        disabled={!sshPublicKey.trim()}
        loading={saving}
        onClick={() => {
          const key = sshPublicKey.trim();
          if (!key) return;
          void onAddSshKey(key).then((added) => {
            if (added) setSshPublicKey("");
          });
        }}
        style={{ marginTop: 12 }}
      >
        Add public key
      </Button>
    </Modal>
  );
}

export function ProjectComputeVms({
  project_id,
  compact = false,
  isVisible = true,
}: {
  project_id?: string;
  compact?: boolean;
  isVisible?: boolean;
}) {
  const projectId = project_id?.trim() || undefined;
  const accountMode = projectId == null;
  const accountSshKeys = useRedux("account", "ssh_keys");
  const accountId = useTypedRedux("account", "account_id");
  const projectMap = useTypedRedux("projects", "project_map");
  const connectedProjectCandidates = useMemo(
    () => vmConnectedProjects(projectMap, accountId),
    [accountId, projectMap],
  );
  const sshKeys = sshKeyOptions(accountSshKeys);
  const cloudflareCountry = useTypedRedux("customize", "country");
  const cloudflareRegionCode = useTypedRedux(
    "customize",
    "cloudflare_region_code",
  );
  const preferredR2Region = mapCountryRegionToR2Region(
    cloudflareCountry,
    cloudflareRegionCode,
  );
  const [rows, setRows] = useState<ComputeVm[]>([]);
  const [allRows, setAllRows] = useState<ComputeVm[]>([]);
  const [volumes, setVolumes] = useState<ComputeVolume[]>([]);
  const { catalog, catalogLoading, catalogError, loadCatalog } =
    useComputeVmCatalog();
  const [agentGrants, setAgentGrants] = useState<ComputeAgentGrant[]>([]);
  const [projectAccess, setProjectAccess] = useState<ComputeVmProjectAccess[]>(
    [],
  );
  const [accessVm, setAccessVm] = useState<ComputeVm>();
  const [detailsVm, setDetailsVmValue] = useState<ComputeVm>();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const setDetailsVm = (vm: ComputeVm) => {
    setDetailsVmValue(vm);
    setDetailsOpen(true);
  };
  const [directSshKeys, setDirectSshKeys] = useState<ComputeVmSshKey[]>([]);
  const [loadingDirectSshKeys, setLoadingDirectSshKeys] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // VMs whose "Save /home now" request is in flight
  const [savingCloudHome, setSavingCloudHome] = useState<string[]>([]);
  const savingCloudHomeIds = useRef(new Set<string>());
  // each VM's latest "Save /home now" request from this browser (its
  // sequence number), whose outcome the row shows
  const [cloudHomeSaveSeqs, setCloudHomeSaveSeqs] = useState<
    Record<string, number>
  >({});
  const [vmModalOpen, setVmModalOpen] = useState(false);
  const [courseConnectedProjectIds, setCourseConnectedProjectIds] = useState<
    Set<string>
  >(new Set());
  useEffect(() => {
    if (!vmModalOpen) return;
    let active = true;
    void resolveCourseConnectedProjectIds({
      projects: connectedProjectCandidates,
      getCourseInfo: ensureProjectCourseInfo,
    }).then((projectIds) => {
      if (active) setCourseConnectedProjectIds(projectIds);
    });
    return () => {
      active = false;
    };
  }, [connectedProjectCandidates, vmModalOpen]);
  const connectedProjects = useMemo(
    () =>
      connectedProjectCandidates.map((project) => ({
        ...project,
        course:
          project.course || courseConnectedProjectIds.has(project.project_id),
      })),
    [connectedProjectCandidates, courseConnectedProjectIds],
  );
  const [vmCreateError, setVmCreateError] = useState<string>();
  const vmCreateAttempt = useRef<VmCreationAttempt | undefined>(undefined);
  const [volumeModalOpen, setVolumeModalOpen] = useState(false);
  const [resizeVolumeTarget, setResizeVolumeTarget] = useState<ComputeVolume>();
  const [ttlVm, setTtlVm] = useState<ComputeVm>();
  const [machineTypeVm, setMachineTypeVm] = useState<ComputeVm>();
  const [startVm, setStartVm] = useState<ComputeVm>();
  const [stopScheduleVm, setStopScheduleVm] = useState<ComputeVm>();
  const [machineTypeError, setMachineTypeError] = useState<string>();
  const [vmInitial, setVmInitial] = useState<VmDraft>();
  const [projectSshPublicKey, setProjectSshPublicKey] = useState<string | null>(
    null,
  );
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const [deleteVmTarget, setDeleteVmTarget] = useState<ComputeVm>();
  const [keptHomesRefresh, setKeptHomesRefresh] = useState(0);

  const load = async ({
    refreshCatalogAndGrants = true,
    showLoading = true,
  }: {
    refreshCatalogAndGrants?: boolean;
    showLoading?: boolean;
  } = {}) => {
    if (showLoading) setLoading(true);
    try {
      const [visibleVms, visibleVolumes, , grants, access] = await Promise.all([
        projectId
          ? webapp_client.conat_client.hub.compute.listProjectVms({
              project_id: projectId,
            })
          : webapp_client.conat_client.hub.compute.listVms({}),
        accountMode
          ? webapp_client.conat_client.hub.compute.listVolumes({})
          : Promise.resolve([]),
        refreshCatalogAndGrants ? loadCatalog() : Promise.resolve(undefined),
        refreshCatalogAndGrants && projectId
          ? webapp_client.conat_client.hub.compute.listAgentGrants({
              project_id: projectId,
            })
          : Promise.resolve(undefined),
        accountMode
          ? webapp_client.conat_client.hub.compute.listVmProjectAccess({})
          : Promise.resolve(undefined),
      ]);
      setAllRows(visibleVms);
      setRows(visibleVms);
      setVolumes(visibleVolumes);
      if (grants != null) setAgentGrants(grants);
      if (access != null) setProjectAccess(access);
      setError(undefined);
    } catch (err) {
      setError(`${err}`);
    } finally {
      if (showLoading) setLoading(false);
    }
  };

  useEffect(() => {
    if (!isVisible) return;
    let disposed = false;
    let firstRun = true;
    let inFlight = false;
    let nextCatalogRefreshAt = 0;
    let refreshCatalogNext = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      if (disposed || !documentIsVisible()) return;
      timer = setTimeout(
        () => void run(),
        VM_REFRESH_BASE_MS + Math.random() * VM_REFRESH_JITTER_MS,
      );
    };

    const run = async () => {
      if (disposed || !documentIsVisible()) return;
      if (inFlight) {
        refreshCatalogNext = true;
        return;
      }
      inFlight = true;
      const refreshCatalogAndGrants =
        refreshCatalogNext || Date.now() >= nextCatalogRefreshAt;
      refreshCatalogNext = false;
      if (refreshCatalogAndGrants) {
        nextCatalogRefreshAt = Date.now() + VM_CATALOG_REFRESH_MS;
      }
      try {
        await load({
          refreshCatalogAndGrants,
          showLoading: firstRun,
        });
      } finally {
        firstRun = false;
        inFlight = false;
        if (disposed || !documentIsVisible()) return;
        if (refreshCatalogNext) {
          void run();
        } else {
          schedule();
        }
      }
    };

    const onVisibilityChange = () => {
      if (timer != null) clearTimeout(timer);
      timer = undefined;
      if (!documentIsVisible()) return;
      refreshCatalogNext = true;
      void run();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void run();
    return () => {
      disposed = true;
      if (timer != null) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [accountMode, isVisible, projectId]);

  useEffect(() => {
    if (!isVisible) return;
    if (!projectId) {
      setProjectSshPublicKey(null);
      return;
    }
    let cancelled = false;
    void readProjectDeployPublicKey(projectId)
      .then((publicKey) => {
        if (!cancelled) {
          setProjectSshPublicKey(publicKey?.trim() || null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProjectSshPublicKey(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isVisible, projectId]);

  useEffect(() => {
    if (!accessVm || !accountMode) {
      setDirectSshKeys([]);
      setLoadingDirectSshKeys(false);
      return;
    }
    let cancelled = false;
    setLoadingDirectSshKeys(true);
    void webapp_client.conat_client.hub.compute
      .listVmSshKeys({ id_or_name: accessVm.id })
      .then((keys) => {
        if (!cancelled) setDirectSshKeys(keys);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingDirectSshKeys(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessVm?.id, accountMode]);

  const defaultVm = (): VmDraft => {
    const defaultProvider = defaultComputeVmProvider(catalog);
    const defaultUi = getComputeVmProviderUi(defaultProvider);
    // Without a catalog, an empty placement until it loads (creating is
    // blocked meanwhile).
    const placement = catalog
      ? defaultUi.defaultPlacement({
          catalog,
          hostCatalog: providerCatalog(catalog, defaultProvider),
          selection: {
            operating_system: "linux",
            storage_mode: "persistent",
            disk_type: defaultUi.capabilities.defaultVolumeDiskType,
          },
          rankRegions: (options) =>
            sortRegionOptionsByPreference({
              options,
              preference: "closest",
              preferredRegion: preferredR2Region,
            }),
        })
      : {
          region: "",
          zone: undefined,
          machine_type: "",
          pricing_model: "on_demand" as const,
          gpu_count: 0,
          boot_disk_gb: 20,
        };
    const pricingModel = placement.pricing_model ?? "on_demand";
    return {
      name: "",
      provider: defaultProvider,
      operating_system: catalog?.defaults.operating_system ?? "linux",
      funding_mode: catalog?.default_funding_mode ?? "account-prepaid",
      architecture: catalog?.defaults.architecture ?? "x86_64",
      region: placement.region ?? "",
      zone: placement.zone,
      machine_type: placement.machine_type ?? "",
      provider_platform: placement.provider_platform,
      pricing_model: pricingModel,
      allow_on_demand_fallback: pricingModel === "spot",
      gpu_type: placement.gpu_type,
      gpu_count: placement.gpu_count ?? 0,
      ttl_minutes: catalog?.defaults.ttl_minutes ?? null,
      stop_after_minutes: 360,
      boot_disk_gb: placement.boot_disk_gb ?? 20,
      create_home_volume: false,
      new_home_volume_name: availableName(
        "vm-home",
        volumes.map((volume) => volume.name),
      ),
      new_home_volume_size_gb: 50,
      connected_project_ids: [],
      use_project_ssh_key: projectSshPublicKey != null,
      configure_project_ssh: projectSshPublicKey != null,
      ssh_public_key: sshKeys[0]?.value ?? "",
    };
  };

  const openSimilar = (vm: ComputeVm) => {
    if (!catalog?.providers.includes(vm.provider)) {
      setError(
        `${computeVmProviderLabel(vm.provider)} is not configured for new managed compute VMs.`,
      );
      return;
    }
    const ttlMinutes = originalTtlMinutes(vm);
    const suggestedVolumeStem = similarName(vm.name, allRows);
    setVmInitial({
      name: "",
      provider: vm.provider,
      operating_system: vm.operating_system ?? "linux",
      funding_mode: vm.funding_mode,
      architecture: vm.architecture,
      region: vm.region,
      zone: vm.zone ?? undefined,
      machine_type: vm.machine_type,
      provider_platform: vm.provider_spec?.platform,
      pricing_model: vm.desired_pricing_model,
      allow_on_demand_fallback: vm.allow_on_demand_fallback,
      ttl_minutes:
        ttlMinutes == null
          ? null
          : Math.min(ttlMinutes, catalog?.limits.max_ttl_minutes ?? ttlMinutes),
      stop_after_minutes: vm.stop_after_minutes ?? null,
      boot_disk_gb: vm.boot_disk_gb,
      create_home_volume: false,
      new_home_volume_name: availableName(
        suggestedVolumeStem + "-home",
        volumes.map((volume) => volume.name),
      ),
      new_home_volume_size_gb: 50,
      connected_project_ids: [],
      use_project_ssh_key: projectSshPublicKey != null,
      configure_project_ssh: projectSshPublicKey != null,
      ssh_public_key: sshKeys[0]?.value ?? "",
    });
    setVmCreateError(undefined);
    setVmModalOpen(true);
  };

  const generateProjectSshKey = async (): Promise<string | undefined> => {
    if (!projectId) return;
    setSaving(true);
    setError(undefined);
    try {
      let publicKey: string | undefined;
      const completed = await runFreshAuthAction(async () => {
        const result =
          await webapp_client.conat_client.hub.projects.generateProjectSshKeySecret(
            {
              browser_id: webapp_client.browser_id,
              project_id: projectId,
            },
          );
        publicKey = result.public_key.trim();
      });
      if (!completed || !publicKey) return;
      setProjectSshPublicKey(publicKey);
      setNotice("Project SSH keypair created and selected for this VM.");
      return publicKey;
    } catch (err) {
      setError(String(err));
      throw err;
    } finally {
      setSaving(false);
    }
  };

  const grantProjectAccess = async (targetProjectId: string) => {
    if (!accessVm) return;
    setSaving(true);
    setError(undefined);
    try {
      const vm = accessVm;
      const completed = await runFreshAuthAction(async () => {
        let publicKey = await readProjectDeployPublicKey(targetProjectId);
        if (!publicKey?.trim()) {
          publicKey = (
            await webapp_client.conat_client.hub.projects.generateProjectSshKeySecret(
              {
                browser_id: webapp_client.browser_id,
                project_id: targetProjectId,
              },
            )
          ).public_key;
        }
        await webapp_client.conat_client.hub.compute.grantVmProjectAccess({
          browser_id: webapp_client.browser_id,
          id_or_name: vm.id,
          project_id: targetProjectId,
          ssh_public_key: publicKey,
          idempotency_key: uuid(),
        });
      });
      if (!completed) return;
      setNotice(`Project SSH access to '${vm.name}' is being configured.`);
      await load({ refreshCatalogAndGrants: false, showLoading: false });
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const revokeProjectAccess = async (targetProjectId: string) => {
    if (!accessVm) return;
    setSaving(true);
    setError(undefined);
    try {
      const vm = accessVm;
      await webapp_client.conat_client.hub.compute.revokeVmProjectAccess({
        id_or_name: vm.id,
        project_id: targetProjectId,
        idempotency_key: uuid(),
      });
      setNotice(`Project SSH access to '${vm.name}' is being removed.`);
      await load({ refreshCatalogAndGrants: false, showLoading: false });
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const addDirectSshKey = async (sshPublicKey: string) => {
    if (!accessVm) return false;
    setSaving(true);
    setError(undefined);
    try {
      const vm = accessVm;
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.authorizeSshKey({
          browser_id: webapp_client.browser_id,
          id_or_name: vm.id,
          ssh_public_key: sshPublicKey,
          idempotency_key: uuid(),
        });
      });
      if (!completed) return false;
      setDirectSshKeys(
        await webapp_client.conat_client.hub.compute.listVmSshKeys({
          id_or_name: vm.id,
        }),
      );
      setNotice(`SSH key access to '${vm.name}' was authorized.`);
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const revokeDirectSshKey = async (sshPublicKey: string) => {
    if (!accessVm) return;
    setSaving(true);
    setError(undefined);
    try {
      const vm = accessVm;
      const keys = await webapp_client.conat_client.hub.compute.revokeSshKey({
        id_or_name: vm.id,
        ssh_public_key: sshPublicKey,
        idempotency_key: uuid(),
      });
      setDirectSshKeys(keys);
      setNotice(`SSH key removal from '${vm.name}' is being reconciled.`);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const createVm = async (values: VmDraft) => {
    setSaving(true);
    setVmCreateError(undefined);
    let createdVolumeName: string | undefined;
    let createdVmName: string | undefined;
    const connectedProjectIds = Array.from(
      new Set(values.connected_project_ids ?? []),
    );
    const creationProjectId = projectId ?? connectedProjectIds[0];
    const attempt = vmCreationAttempt(
      vmCreateAttempt.current,
      values,
      creationProjectId,
    );
    vmCreateAttempt.current = attempt;
    const { vmKey, volumeKey } = attempt;
    try {
      const completed = await runFreshAuthAction(async () => {
        const projectKeys = await prepareConnectedProjectSshKeys({
          projectIds: connectedProjectIds,
          ensureProjectKey: ensureProjectDeployPublicKey,
        });
        const primaryProjectKey = creationProjectId
          ? (projectKeys.get(creationProjectId) ??
            (await ensureProjectDeployPublicKey(creationProjectId)).trim())
          : null;
        const prepared = await prepareCourseFundedVmValues({
          values,
          project_id: creationProjectId,
          projectSshPublicKey: primaryProjectKey,
          generateProjectSshKey: async () => primaryProjectKey ?? "",
        });
        if (projectId && prepared.projectSshPublicKey !== projectSshPublicKey) {
          setProjectSshPublicKey(prepared.projectSshPublicKey);
        }
        const createValues =
          creationProjectId && primaryProjectKey
            ? {
                ...prepared.values,
                configure_project_ssh: true,
                ssh_public_key: primaryProjectKey,
              }
            : prepared.values;
        const vm = await createVmWithHomeVolume({
          api: webapp_client.conat_client.hub.compute,
          values: createValues,
          project_id: creationProjectId,
          browser_id: webapp_client.browser_id,
          vmKey,
          volumeKey,
          onVolumeCreated: (volume) => {
            createdVolumeName = volume.name;
          },
        });
        createdVmName = vm.name;
        await grantAdditionalVmProjectAccess({
          api: webapp_client.conat_client.hub.compute,
          browser_id: webapp_client.browser_id,
          vm_id: vm.id,
          primary_project_id: creationProjectId,
          projectKeys,
          idempotencyKey: vmKey,
        });
        const directSshKey = `${values.ssh_public_key ?? ""}`.trim();
        if (
          !values.funding_source &&
          directSshKey &&
          directSshKey !== primaryProjectKey
        ) {
          await webapp_client.conat_client.hub.compute.authorizeSshKey({
            browser_id: webapp_client.browser_id,
            id_or_name: vm.id,
            ssh_public_key: directSshKey,
            idempotency_key: `${vmKey}:direct-ssh`,
          });
        }
      });
      if (!completed) return;
      vmCreateAttempt.current = undefined;
      setVmModalOpen(false);
      setNotice(`VM '${values.name}' requested.`);
      await load();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setVmCreateError(
        createdVmName
          ? `VM '${createdVmName}' was created, but SSH access setup did not finish: ${message}. Retry creation to safely resume the same request.`
          : createdVolumeName
            ? "Volume '" +
              createdVolumeName +
              "' was created and retained, but VM creation failed: " +
              message
            : message,
      );
    } finally {
      setSaving(false);
    }
  };

  const deleteVm = async (vm: ComputeVm, cloudHome?: CloudHomeOnDelete) => {
    setError(undefined);
    setDeleteVmTarget(undefined);
    // the owner must say what happens to a cloud /home: never left implicit
    if (vmHasCloudHome(vm) && !cloudHome) {
      setError(
        `Choose whether to delete or keep the /home of '${vm.name}' before deleting it.`,
      );
      return;
    }
    try {
      const idempotency_key = uuid();
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.deleteVm({
          id_or_name: vm.id,
          idempotency_key,
          browser_id: webapp_client.browser_id,
          ...(cloudHome ? { cloud_home: cloudHome } : {}),
        });
      });
      if (!completed) return;
      setNotice(
        cloudHome === "keep"
          ? `VM '${vm.name}' is being deleted; its /home is kept under Kept /home data.`
          : cloudHome === "delete"
            ? `VM '${vm.name}' is being deleted, with its /home.`
            : `VM '${vm.name}' is being deleted.`,
      );
      setKeptHomesRefresh((n) => n + 1);
      await load();
    } catch (err) {
      setError(`${err}`);
    }
  };

  const revokeAgentGrant = async (grant: ComputeAgentGrant) => {
    setError(undefined);
    try {
      await webapp_client.conat_client.hub.compute.revokeAgentGrant({
        grant_id: grant.grant_id,
      });
      setNotice("The Codex VM authorization was revoked.");
      await load();
    } catch (err) {
      setError(`${err}`);
    }
  };

  const setVmRunning = async (
    vm: ComputeVm,
    running: boolean,
    stopAfterMinutes?: number | null,
    bootDiskGb?: number,
  ): Promise<boolean> => {
    setError(undefined);
    try {
      const action = running ? "startVm" : "stopVm";
      const execute = async () => {
        await webapp_client.conat_client.hub.compute[action]({
          id_or_name: vm.id,
          idempotency_key: uuid(),
          ...(running ? { browser_id: webapp_client.browser_id } : {}),
          ...(running && stopAfterMinutes !== undefined
            ? { stop_after_minutes: stopAfterMinutes }
            : {}),
          ...(running && bootDiskGb !== undefined
            ? { boot_disk_gb: bootDiskGb }
            : {}),
        });
      };
      if (running) {
        const completed = await runFreshAuthAction(execute);
        if (!completed) return false;
        noteVmStartRequested(vm.id);
      } else {
        await execute();
      }
      setNotice(`VM '${vm.name}' is ${running ? "starting" : "stopping"}.`);
      await load();
      return true;
    } catch (err) {
      setError(`${err}`);
      return false;
    }
  };

  const saveCloudHomeNow = async (vm: ComputeVm) => {
    // a second click while the first request is in flight sends nothing
    if (savingCloudHomeIds.current.has(vm.id)) return;
    savingCloudHomeIds.current.add(vm.id);
    setSavingCloudHome((ids) => [...ids, vm.id]);
    setError(undefined);
    try {
      const result = await webapp_client.conat_client.hub.compute.saveCloudHome(
        {
          id_or_name: vm.id,
          idempotency_key: uuid(),
        },
      );
      const seq = result?.cloud_home_save_seq;
      if (seq != null && seq > 0) {
        setCloudHomeSaveSeqs((seqs) => ({ ...seqs, [vm.id]: seq }));
      }
      setNotice(`Saving /home of '${vm.name}' to cloud storage.`);
      await load();
    } catch (err) {
      // e.g. the cooldown: "saved less than a minute ago; try again in 42 s"
      setError(`${(err as Error)?.message ?? err}`);
    } finally {
      savingCloudHomeIds.current.delete(vm.id);
      setSavingCloudHome((ids) => ids.filter((id) => id !== vm.id));
    }
  };

  const saveVmStopSchedule = async (
    vm: ComputeVm,
    stopAfterMinutes: number | null,
  ): Promise<boolean> => {
    setError(undefined);
    try {
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.startVm({
          id_or_name: vm.id,
          idempotency_key: uuid(),
          browser_id: webapp_client.browser_id,
          stop_after_minutes: stopAfterMinutes,
        });
      });
      if (!completed) return false;
      setNotice(`Shutdown timer for '${vm.name}' was updated.`);
      await load();
      return true;
    } catch (err) {
      setError(`${err}`);
      return false;
    }
  };

  // the owner's choice while a cloud /home VM's stop waits for them
  const stopVmDiscardUnsaved = async (vm: ComputeVm) => {
    setError(undefined);
    try {
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.stopVmDiscardUnsaved({
          id_or_name: vm.id,
          idempotency_key: uuid(),
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setNotice(
        `VM '${vm.name}' is stopping without saving /home; unsaved changes are discarded.`,
      );
      await load();
    } catch (err) {
      setError(`${(err as Error)?.message ?? err}`);
    }
  };

  const changeVmPricing = async (vm: ComputeVm) => {
    const pricing_model =
      vm.desired_pricing_model === "spot" ? "on_demand" : "spot";
    setError(undefined);
    try {
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.setVmPricingModel({
          id_or_name: vm.id,
          pricing_model,
          idempotency_key: uuid(),
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setNotice(
        `VM '${vm.name}' will use ${pricingLabel(pricing_model)} when it starts.`,
      );
      await load();
    } catch (err) {
      setError(`${err}`);
    }
  };

  // "No capacity": change a stopped VM to a machine in stock, then offer
  // the usual start confirmation.
  const switchMachineAndStart = async (vm: ComputeVm, machineType: string) => {
    setError(undefined);
    try {
      let updated: ComputeVm | undefined;
      const completed = await runFreshAuthAction(async () => {
        updated = await webapp_client.conat_client.hub.compute.setVmMachineType(
          {
            id_or_name: vm.id,
            machine_type: machineType,
            idempotency_key: uuid(),
            browser_id: webapp_client.browser_id,
          },
        );
      });
      if (!completed) return;
      await load();
      setStartVm(updated ?? { ...vm, machine_type: machineType });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveVmMachineType = async (
    machineType: string,
    region?: string,
    provider?: ManagedComputeProviderId,
    platform?: string,
  ) => {
    if (!machineTypeVm) return;
    setSaving(true);
    setMachineTypeError(undefined);
    const moving = !!region && region !== machineTypeVm.region;
    const switching = !!provider && provider !== machineTypeVm.provider;
    try {
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.setVmMachineType({
          id_or_name: machineTypeVm.id,
          machine_type: machineType,
          ...(moving ? { region } : {}),
          ...(switching ? { provider } : {}),
          ...(platform ? { provider_platform: platform } : {}),
          idempotency_key: uuid(),
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setNotice(
        switching
          ? `'${machineTypeVm.name}' will start as ${machineType} on ${findComputeVmProviderUi(provider)?.label ?? provider} in ${region ?? machineTypeVm.region}.`
          : moving
            ? `'${machineTypeVm.name}' will start as ${machineType} in ${region}.`
            : `Machine type for '${machineTypeVm.name}' changed to ${machineType}.`,
      );
      setMachineTypeVm(undefined);
      await load();
    } catch (err) {
      setMachineTypeError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const changeVmFunding = (vm: ComputeVm) => {
    let fundingMode = vm.funding_mode;
    Modal.confirm({
      title: `Change funding for ${vm.name}`,
      content: (
        <Select
          defaultValue={fundingMode}
          style={{ marginTop: 12, width: "100%" }}
          options={(catalog?.funding_modes ?? []).map((mode) => ({
            value: mode.value,
            label: mode.allowed ? mode.label : `${mode.label} (${mode.reason})`,
            disabled: !mode.allowed,
          }))}
          onChange={(value) => {
            fundingMode = value;
          }}
        />
      ),
      okText: "Change funding",
      onOk: async () => {
        if (fundingMode === vm.funding_mode) return;
        const completed = await runFreshAuthAction(async () => {
          await webapp_client.conat_client.hub.compute.setVmFundingMode({
            id_or_name: vm.id,
            funding_mode: fundingMode,
            idempotency_key: uuid(),
            browser_id: webapp_client.browser_id,
          });
        });
        if (!completed) throw new Error("Fresh authorization was cancelled.");
        setNotice(`Funding for '${vm.name}' changed to ${fundingMode}.`);
        await load();
      },
    });
  };

  const changeVolumeFunding = (volume: ComputeVolume) => {
    if (volumeCourseSource(volume)) {
      Modal.info({
        title: `Funding for ${volume.name}`,
        content: <VolumeFundingStatus volume={volume} />,
      });
      return;
    }
    let fundingMode = volume.funding_mode;
    Modal.confirm({
      title: `Change funding for ${volume.name}`,
      content: (
        <Select
          defaultValue={fundingMode}
          style={{ marginTop: 12, width: "100%" }}
          options={(catalog?.funding_modes ?? []).map((mode) => ({
            value: mode.value,
            label: mode.allowed ? mode.label : `${mode.label} (${mode.reason})`,
            disabled: !mode.allowed,
          }))}
          onChange={(value) => {
            fundingMode = value;
          }}
        />
      ),
      okText: "Change funding",
      onOk: async () => {
        if (fundingMode === volume.funding_mode) return;
        const completed = await runFreshAuthAction(async () => {
          await webapp_client.conat_client.hub.compute.setVolumeFundingMode({
            id_or_name: volume.id,
            funding_mode: fundingMode,
            idempotency_key: uuid(),
            browser_id: webapp_client.browser_id,
          });
        });
        if (!completed) throw new Error("Fresh authorization was cancelled.");
        setNotice(`Funding for '${volume.name}' changed to ${fundingMode}.`);
        await load();
      },
    });
  };

  const saveVmTtl = async (values: TtlDraft) => {
    if (!ttlVm) return;
    setSaving(true);
    setError(undefined);
    try {
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.setVmTtl({
          id_or_name: ttlVm.id,
          ...(values.action === "extend"
            ? { extend_minutes: values.minutes }
            : {
                ttl_minutes: values.action === "clear" ? null : values.minutes,
              }),
          idempotency_key: uuid(),
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setNotice(`Deletion deadline for '${ttlVm.name}' updated.`);
      setTtlVm(undefined);
      await load();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSaving(false);
    }
  };

  const createVolume = async (values: VolumeDraft) => {
    setSaving(true);
    setError(undefined);
    const idempotency_key = uuid();
    try {
      const problem = volumeCreateCliProblem(values);
      if (problem) throw Error(problem);
      const completed = await runFreshAuthAction(async () => {
        if (values.funding_source)
          requireSponsoredHomeVolumes(
            await webapp_client.conat_client.hub.compute.getCatalog({}),
          );
        await webapp_client.conat_client.hub.compute.createVolume({
          project_id,
          name: values.name,
          provider: values.provider,
          funding_mode: values.funding_mode,
          funding_source: values.funding_source,
          accept_course_retention: values.accept_course_retention,
          region: values.region,
          zone: values.zone,
          size_gb: values.size_gb,
          idempotency_key,
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setVolumeModalOpen(false);
      setNotice(`Volume '${values.name}' requested.`);
      await load();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSaving(false);
    }
  };

  const resizeVolume = async (values: VolumeResizeDraft) => {
    if (!resizeVolumeTarget) return;
    setSaving(true);
    setError(undefined);
    const idempotency_key = uuid();
    try {
      const funding = volumeResizeFunding(resizeVolumeTarget);
      const completed = await runFreshAuthAction(async () => {
        if (volumeCourseSource(resizeVolumeTarget))
          requireSponsoredHomeVolumes(
            await webapp_client.conat_client.hub.compute.getCatalog({}),
          );
        await webapp_client.conat_client.hub.compute.resizeVolume({
          id_or_name: resizeVolumeTarget.id,
          size_gb: values.size_gb,
          ...funding,
          idempotency_key,
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setNotice(
        "Volume '" +
          resizeVolumeTarget.name +
          "' is growing to " +
          values.size_gb +
          " GB.",
      );
      setResizeVolumeTarget(undefined);
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const deleteVolume = async (volume: ComputeVolume) => {
    setError(undefined);
    const idempotency_key = uuid();
    try {
      const completed = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.deleteVolume({
          id_or_name: volume.id,
          confirm_name: volume.name,
          idempotency_key,
          browser_id: webapp_client.browser_id,
        });
      });
      if (!completed) return;
      setNotice(`Volume '${volume.name}' is being deleted.`);
      await load();
    } catch (err) {
      setError(`${err}`);
    }
  };

  const volumesById = new Map(volumes.map((volume) => [volume.id, volume]));

  const vmColumns: ColumnsType<ComputeVm> = [
    {
      title: "Server",
      dataIndex: "name",
      fixed: "left",
      width: 250,
      render: (name: string, vm) => {
        const home = vm.home_volume_id
          ? volumesById.get(vm.home_volume_id)
          : undefined;
        return (
          <Space direction="vertical" size={1} style={{ minWidth: 0 }}>
            <Button
              type="link"
              aria-label={`View details for ${name}`}
              onClick={() => setDetailsVm(vm)}
              style={{ height: "auto", padding: 0, textAlign: "left" }}
            >
              <Text strong style={{ color: "inherit", fontSize: 15 }}>
                {name}
              </Text>
            </Button>
            {accountMode && findComputeVmProviderUi(vm.provider) != null ? (
              <Button
                type="link"
                aria-label={`Change machine type of ${name}: ${vmHardwareSummary(vm)}`}
                title={`${vm.machine_type} · ${computeVmProviderLabel(vm.provider)} ${vm.zone ?? vm.region}`}
                onClick={() => {
                  setMachineTypeError(undefined);
                  setMachineTypeVm(vm);
                }}
                style={{
                  color: "inherit",
                  height: "auto",
                  padding: 0,
                  textAlign: "left",
                  whiteSpace: "normal",
                }}
              >
                {vmHardwareSummary(vm)}
              </Button>
            ) : (
              <Text>{vmHardwareSummary(vm)}</Text>
            )}
            <Text type="secondary" style={{ fontSize: 12 }}>
              {computeVmProviderLabel(vm.provider)} · {vm.zone ?? vm.region}
            </Text>
            {home && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                /home{"\u00a0"}
                {home.effective_size_gb}
                {"\u00a0"}GB
              </Text>
            )}
            {vmHasTemporaryHome(vm) && (
              <Tag
                color="red"
                title="No /home volume: everything in /home is erased every time this VM stops."
                style={{ width: "fit-content" }}
              >
                Temporary /home
              </Tag>
            )}
            {vmHasCloudHome(vm) && (
              // The Tooltip sets (and clears) aria-describedby on its direct
              // child, so the description is on the Tag inside it: a
              // focusable note (focus shows the tooltip) described by the
              // same text, hidden, for screen readers.
              <Tooltip title={CLOUD_HOME_TAG_TIP} trigger={["hover", "focus"]}>
                <span style={{ width: "fit-content" }}>
                  <Tag
                    tabIndex={0}
                    role="note"
                    aria-label="Cloud /home"
                    aria-describedby={`cloud-home-tip-${vm.id}`}
                  >
                    Cloud /home
                  </Tag>
                  <span id={`cloud-home-tip-${vm.id}`} hidden>
                    {CLOUD_HOME_TAG_TIP}
                  </span>
                </span>
              </Tooltip>
            )}
            {accountMode && (
              <Button
                type="link"
                size="small"
                onClick={() => setAccessVm(vm)}
                style={{ height: "auto", padding: 0, fontSize: 12 }}
              >
                {projectAccessLabel(
                  projectAccess.filter(
                    ({ vm_id, revoked_at }) => vm_id === vm.id && !revoked_at,
                  ).length,
                )}
              </Button>
            )}
          </Space>
        );
      },
    },
    {
      title: "Status",
      dataIndex: "state",
      width: 190,
      render: (state: string, vm) => {
        const providerState = vm.provider_state;
        const displayState = vmDisplayState(vm);
        const providerObservationStale =
          vm.provider_observed_at != null &&
          // only a running VM is observed continuously
          vm.state === "ready" &&
          Date.now() - new Date(vm.provider_observed_at).valueOf() > 2 * 60_000;
        const recoverySummary =
          state === "recovering" || vm.effective_pricing_model === "on_demand"
            ? vmSpotRecoverySummary(vm)
            : undefined;
        const startupExpectation = vmStartupExpectation(
          vm,
          Date.now(),
          vmStartRequestedAt(vm.id),
        );
        return (
          <Space
            direction="vertical"
            size={1}
            style={{ minWidth: 0, width: "100%", maxWidth: "100%" }}
          >
            <Popover
              trigger="click"
              title={`Status of ${vm.name}`}
              content={
                <Space direction="vertical" size={4} style={{ maxWidth: 430 }}>
                  <Text>CoCalc state: {state}</Text>
                  <Text>Desired state: {vm.desired_state}</Text>
                  <Text>Cloud state: {providerState ?? "not observed"}</Text>
                  {vm.provider_observed_at && (
                    <Text type="secondary">
                      Cloud observed{" "}
                      <TimeAgo date={new Date(vm.provider_observed_at)} />
                    </Text>
                  )}
                  {vm.provider_observation_error && (
                    <Text
                      type="danger"
                      copyable={{ text: vm.provider_observation_error }}
                    >
                      {vm.provider_observation_error}
                    </Text>
                  )}
                  {vm.error && (
                    <Text type="danger" copyable={{ text: vm.error }}>
                      {vm.error}
                    </Text>
                  )}
                </Space>
              }
            >
              <Button
                type="text"
                aria-label={`${displayState} status; show details`}
                style={{ height: "auto", padding: 0 }}
              >
                <Tag
                  color={
                    providerObservationStale
                      ? "orange"
                      : displayState === "running" || displayState === "ready"
                        ? "green"
                        : displayState === "error" || displayState === "failed"
                          ? "red"
                          : undefined
                  }
                  style={{ marginInlineEnd: 0 }}
                >
                  {displayState.charAt(0).toUpperCase() + displayState.slice(1)}
                </Tag>
              </Button>
            </Popover>
            {providerObservationStale && vm.provider_observed_at && (
              <Text type="warning" style={{ fontSize: 12 }}>
                Last checked{" "}
                <TimeAgo date={new Date(vm.provider_observed_at)} />
              </Text>
            )}
            {stopDeletesServer(vm) && state === "stopped" && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {vmHasTemporaryHome(vm)
                  ? "Server and its temporary /home deleted"
                  : vmHasCloudHome(vm)
                    ? "Server deleted; /home saved in cloud storage"
                    : "Server deleted; /home kept"}
              </Text>
            )}
            {vmHasCloudHome(vm) && (
              <CloudHomeSaveStatus
                vm={vm}
                saveRequestSeq={cloudHomeSaveSeqs[vm.id]}
                onDiscardUnsaved={
                  accountMode ? () => stopVmDiscardUnsaved(vm) : undefined
                }
              />
            )}
            {vm.provider_observation_error &&
              !((state === "failed" || state === "stopped") && vm.error) && (
                <Popover
                  trigger="click"
                  title="Cloud status check failed"
                  content={
                    <Text
                      type="secondary"
                      copyable={{ text: vm.provider_observation_error }}
                    >
                      {vm.provider_observation_error}
                    </Text>
                  }
                >
                  <Button
                    danger
                    size="small"
                    type="link"
                    style={{
                      padding: 0,
                      height: "auto",
                      maxWidth: "100%",
                      whiteSpace: "normal",
                      overflowWrap: "anywhere",
                      textAlign: "left",
                    }}
                  >
                    <ExclamationCircleOutlined aria-hidden /> Cloud check issue
                  </Button>
                </Popover>
              )}
            {vm.stop_at && vm.desired_state === "running" && (
              <VmShutdownButton
                name={vm.name}
                stopAt={vm.stop_at}
                onClick={() => setStopScheduleVm(vm)}
              />
            )}
            {vm.expires_at && (
              <Text type="secondary">
                Deletes <TimeAgo date={new Date(vm.expires_at)} />
              </Text>
            )}
            {recoverySummary && <Text type="secondary">{recoverySummary}</Text>}
            {startupExpectation && (
              <Text
                type={
                  startupExpectation.takingLongerThanUsual
                    ? "warning"
                    : "secondary"
                }
                style={{ fontSize: 12 }}
              >
                {startupExpectation.text}
              </Text>
            )}
            {(state === "failed" || state === "stopped") && vm.error && (
              <Popover
                trigger="click"
                title={providerErrorSummary(vm.error)}
                content={
                  <Space
                    direction="vertical"
                    size={8}
                    style={{ maxWidth: 430 }}
                  >
                    {/ZONE_RESOURCE_POOL_EXHAUSTED|not enough resources/i.test(
                      vm.error,
                    ) && (
                      <Text>
                        Stop this VM, choose another machine type, then start it
                        again. If the zone remains out of capacity, create a VM
                        in another zone.
                      </Text>
                    )}
                    {accountMode &&
                      state === "stopped" &&
                      /no capacity/i.test(vm.error) && (
                        <CapacityAlternatives
                          vm={vm}
                          catalog={catalog}
                          onSwitch={(target, machineType) =>
                            void switchMachineAndStart(target, machineType)
                          }
                        />
                      )}
                    <Text type="secondary" copyable={{ text: vm.error }}>
                      {vm.error}
                    </Text>
                  </Space>
                }
              >
                <Button
                  danger
                  size="small"
                  type="link"
                  style={{
                    padding: 0,
                    height: "auto",
                    maxWidth: "100%",
                    whiteSpace: "normal",
                    overflowWrap: "anywhere",
                    textAlign: "left",
                  }}
                >
                  <ExclamationCircleOutlined aria-hidden />{" "}
                  {providerErrorSummary(vm.error)}
                </Button>
              </Popover>
            )}
          </Space>
        );
      },
    },
    {
      title: "Cost",
      width: 190,
      render: (_, vm) => {
        const egress = vm.egress_summary;
        const gb = Number(egress.current_month_bytes ?? 0) / 1_000_000_000;
        const cost = Number(egress.current_month_cost_usd ?? 0);
        const estimate = vmStoredPriceEstimate(vm);
        const standardEstimate = vmStoredRunningPriceEstimate(vm, "on_demand");
        const spotEstimate = vmStoredRunningPriceEstimate(vm, "spot");
        const stoppedEstimate = vmStoredStoppedPriceEstimate(
          vm,
          vm.home_volume_id ? volumesById.get(vm.home_volume_id) : undefined,
        );
        const egressLabel = egressRateLabel(vm);
        const freeEgress = providerEgressIsFree(vm.provider);
        const showingStopped = vm.state === "stopped";
        return (
          <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Popover
              trigger="click"
              title={`Cost and usage for ${vm.name}`}
              content={
                <Space
                  direction="vertical"
                  size={10}
                  style={{ width: 430, maxWidth: "80vw" }}
                >
                  {estimate ? (
                    <HostPriceBreakdown
                      estimate={estimate}
                      title={`${pricingLabel(vm.effective_pricing_model)} running cost`}
                    />
                  ) : (
                    <Text>Running cost: {hourlyPrice(vm)}</Text>
                  )}
                  {vmOffersSpot(vm) &&
                    vm.effective_pricing_model !== "spot" &&
                    spotEstimate && (
                      <Text>
                        Spot running cost: {spotEstimate.hourly_label}
                      </Text>
                    )}
                  {vmOffersSpot(vm) &&
                    vm.effective_pricing_model === "spot" &&
                    standardEstimate && (
                      <Text>
                        Standard running cost: {standardEstimate.hourly_label}
                      </Text>
                    )}
                  {stoppedEstimate && (
                    <HostPriceBreakdown
                      compact
                      estimate={stoppedEstimate}
                      title="Stopped cost"
                    />
                  )}
                  <Text>
                    Outgoing traffic (egress) this month:{" "}
                    {gb.toFixed(gb >= 10 ? 1 : 3)} GB ·{" "}
                    {freeEgress
                      ? "free"
                      : vm.funding_mode === "site-funded"
                        ? "$0.10/GB · paid by site"
                        : `$0.10/GB · $${cost.toFixed(2)} charged`}
                  </Text>
                  <Text type="secondary">
                    Lifetime egress:{" "}
                    {(Number(egress.lifetime_bytes) / 1_000_000_000).toFixed(3)}{" "}
                    GB · ${Number(egress.lifetime_cost_usd).toFixed(2)}.
                    {egress.stale
                      ? " Usage reporting is delayed; these totals may lag."
                      : ""}
                  </Text>
                  <Text type="secondary">
                    {stopDeletesServer(vm)
                      ? "Stopping deletes the server; only the /home volume is billed while stopped."
                      : "The boot disk remains billable while stopped and cannot currently be enlarged after creation."}
                  </Text>
                  <Text type="secondary">
                    About egress
                    <FundingHelp title="Egress">
                      Egress means all outgoing network traffic from this VM,
                      including downloads from it, SSH responses, and notebook
                      results sent back to your project. Usage is metered
                      continuously and charged as reports are processed, with a
                      five-minute finalization delay plus provider/reporting
                      latency. Totals normally update within minutes, not once
                      per day; delayed reports can take longer. GCP samples this
                      metric every 60 seconds, a sample can take up to another
                      150 seconds to appear, and course-funded VMs are checked
                      about every 60 seconds. CoCalc requests a stop after the
                      network spending threshold is observed. Because
                      measurement happens after traffic is sent, the course
                      payer remains responsible for finalized usage reported
                      after that threshold. Incoming traffic is not egress. The
                      provider's rate shown here applies.
                    </FundingHelp>
                  </Text>
                </Space>
              }
            >
              <Button
                type="link"
                style={{
                  height: "auto",
                  maxWidth: "100%",
                  overflow: "hidden",
                  padding: 0,
                  textAlign: "left",
                  whiteSpace: "normal",
                  width: "100%",
                }}
              >
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                    width: "100%",
                    whiteSpace: "normal",
                  }}
                >
                  <Text strong style={{ fontSize: 15 }}>
                    {showingStopped
                      ? (stoppedEstimate?.monthly_label ?? "—")
                      : (estimate?.hourly_label ?? hourlyPrice(vm))}
                  </Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {showingStopped
                      ? `while stopped${
                          estimate ? ` · running ${estimate.hourly_label}` : ""
                        }`
                      : `${
                          vmOffersSpot(vm) &&
                          vm.effective_pricing_model === "spot"
                            ? "Spot · "
                            : ""
                        }while running${
                          stoppedEstimate
                            ? ` · stopped ${stoppedEstimate.monthly_label}`
                            : ""
                        }`}
                  </Text>
                  {!freeEgress && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {egressLabel} · {gb.toFixed(gb >= 10 ? 1 : 3)} GB
                      {egress.stale ? " · usage reporting delayed" : ""}
                    </Text>
                  )}
                </span>
              </Button>
            </Popover>
          </Space>
        );
      },
    },
    ...(rows.some((vm) => vm.funding_status)
      ? [
          {
            title: "Course funding",
            width: 230,
            render: (_, vm: ComputeVm) =>
              vm.funding_status ? (
                <VmFundingStatus funding={vm.funding_status} compact />
              ) : (
                <Text type="secondary">No course funding</Text>
              ),
          } as ColumnsType<ComputeVm>[number],
        ]
      : []),
    {
      title: "Actions",
      width: 220,
      render: (_, vm) => {
        const cliCommand = `cocalc vm ssh ${vm.name}`;
        const directCommand = vm.public_hostname
          ? `ssh ${vm.ssh_user || "user"}@${vm.public_hostname}`
          : undefined;
        const projectSshCommand =
          projectId && vm.state === "ready"
            ? `ssh ${vm.ssh_alias || vm.name}`
            : undefined;
        const directRdpTunnelCommand =
          vm.operating_system === "windows" && vm.public_hostname
            ? `ssh -N -L 3389:localhost:3389 ${vm.ssh_user || "user"}@${vm.public_hostname}`
            : undefined;
        const linkedProjectCount = projectAccess.filter(
          ({ vm_id, revoked_at }) => vm_id === vm.id && !revoked_at,
        ).length;
        return (
          <Flex gap={6} wrap align="center">
            <VmPowerControls
              vm={vm}
              accountMode={accountMode}
              accountId={accountId}
              homeGb={
                vm.home_volume_id
                  ? volumesById.get(vm.home_volume_id)?.effective_size_gb
                  : undefined
              }
              disabledReason={
                findComputeVmProviderUi(vm.provider) == null
                  ? UNKNOWN_PROVIDER_ACTION_REASON
                  : undefined
              }
              onStop={() => void setVmRunning(vm, false)}
              onStart={() => {
                // a start that provisions a new instance first shows whether
                // capacity is available
                if (
                  findComputeVmProviderUi(vm.provider)?.capabilities
                    .stopKeepsInstance === false
                ) {
                  setStartVm(vm);
                } else {
                  void setVmRunning(vm, true);
                }
              }}
            />
            <Popover
              trigger="click"
              placement="bottomRight"
              title={`Connect to ${vm.name}`}
              content={
                <Space
                  direction="vertical"
                  size={10}
                  style={{
                    maxHeight: "calc(100vh - 140px)",
                    maxWidth: 430,
                    overflowY: "auto",
                    paddingRight: 6,
                    width: 390,
                  }}
                >
                  {projectSshCommand && (
                    <div>
                      <Text type="secondary">From this project</Text>
                      <br />
                      <Text code copyable={{ text: projectSshCommand }}>
                        {projectSshCommand}
                      </Text>
                      <br />
                      <Text type="secondary">
                        This shortcut is managed in .ssh/config.
                      </Text>
                    </div>
                  )}
                  <div>
                    <Text type="secondary">CoCalc CLI</Text>
                    <br />
                    <Text code copyable={{ text: cliCommand }}>
                      {cliCommand}
                    </Text>
                  </div>
                  {vm.public_hostname && (
                    <div>
                      <Text type="secondary">DNS hostname</Text>
                      <br />
                      <Text copyable={{ text: vm.public_hostname }}>
                        {vm.public_hostname}
                      </Text>
                    </div>
                  )}
                  {directCommand ? (
                    <div>
                      <Text type="secondary">Direct SSH</Text>
                      <br />
                      <Text code copyable={{ text: directCommand }}>
                        {directCommand}
                      </Text>
                    </div>
                  ) : (
                    <Text type="secondary">
                      A public address will appear when the VM is ready.
                    </Text>
                  )}
                  {vm.operating_system === "windows" && (
                    <div>
                      <Text type="secondary">Remote Desktop</Text>
                      <br />
                      <Text
                        code
                        copyable={{ text: `cocalc vm rdp ${vm.name}` }}
                      >
                        cocalc vm rdp {vm.name}
                      </Text>
                      <br />
                      <Text type="secondary">
                        Generates a fresh password and a private SSH tunnel; TCP
                        3389 is not public.
                      </Text>
                      {directRdpTunnelCommand && (
                        <>
                          <br />
                          <br />
                          <Text type="secondary">Manual SSH tunnel</Text>
                          <br />
                          <Text
                            code
                            copyable={{ text: directRdpTunnelCommand }}
                          >
                            {directRdpTunnelCommand}
                          </Text>
                          <br />
                          <Text type="secondary">
                            If RDP credentials are already configured, connect
                            your RDP client to localhost:3389. This command does
                            not create or reset the Windows password.
                          </Text>
                        </>
                      )}
                    </div>
                  )}
                  <Text type="secondary">
                    Public TCP ports: {vm.public_ports.join(", ")}. HTTPS
                    certificates and services are managed by you.
                  </Text>
                  <Text>
                    Run notebook code on this VM using a remote Jupyter kernel
                    while keeping the notebook in your CoCalc project.
                  </Text>
                  <Button
                    onClick={() =>
                      projectId
                        ? openProjectDocs({
                            projectId,
                            slug: "jupyter/remote-kernels",
                          })
                        : openAppDocs("jupyter/remote-kernels")
                    }
                  >
                    Remote Jupyter kernels
                  </Button>
                </Space>
              }
            >
              <Button
                size="small"
                type={vm.state === "ready" ? "primary" : "default"}
              >
                Connect
              </Button>
            </Popover>
            {accountMode && (
              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    {
                      key: "projects",
                      label: `Project access (${linkedProjectCount})…`,
                    },
                    {
                      key: "details",
                      label: "Details…",
                    },
                    ...(canSaveCloudHomeNow(vm)
                      ? [
                          {
                            key: "save-home",
                            disabled:
                              !!vm.cloud_home_status?.saving ||
                              savingCloudHome.includes(vm.id),
                            label:
                              vm.cloud_home_status?.saving ||
                              savingCloudHome.includes(vm.id)
                                ? "Saving /home…"
                                : "Save /home now",
                          },
                        ]
                      : []),
                    { type: "divider" },
                    {
                      key: "machine-type",
                      disabled: findComputeVmProviderUi(vm.provider) == null,
                      label:
                        findComputeVmProviderUi(vm.provider) == null
                          ? "Change machine type (reload this page first)"
                          : "Change machine type",
                    },
                    ...(vmOffersSpot(vm) || vm.desired_pricing_model === "spot"
                      ? [
                          {
                            key: "pricing-model",
                            disabled: vm.state !== "stopped",
                            label:
                              vm.state === "stopped"
                                ? vm.desired_pricing_model === "spot"
                                  ? "Use Standard pricing"
                                  : "Use Spot pricing"
                                : "Change pricing (stop first)",
                          },
                        ]
                      : []),
                    {
                      key: "deadline",
                      label: vm.expires_at
                        ? "Change deletion deadline"
                        : "Set deletion deadline",
                    },
                    {
                      key: "similar",
                      disabled: !catalog?.providers.includes(vm.provider),
                      label: catalog?.providers.includes(vm.provider)
                        ? "Create similar"
                        : "Create similar (provider unavailable)",
                    },
                    { key: "funding", label: "Change funding" },
                    { type: "divider" },
                    {
                      key: "delete",
                      danger: true,
                      disabled: vm.state === "deleting",
                      label: "Delete VM",
                    },
                  ],
                  onClick: ({ key }) => {
                    if (key === "projects") {
                      setAccessVm(vm);
                    } else if (key === "details") {
                      setDetailsVm(vm);
                    } else if (key === "save-home") {
                      void saveCloudHomeNow(vm);
                    } else if (key === "machine-type") {
                      setMachineTypeError(undefined);
                      setMachineTypeVm(vm);
                    } else if (key === "pricing-model") {
                      Modal.confirm({
                        title:
                          vm.desired_pricing_model === "spot"
                            ? `Use Standard pricing for ${vm.name}?`
                            : `Use Spot pricing for ${vm.name}?`,
                        content:
                          vm.desired_pricing_model === "spot"
                            ? "The next start uses more reliable Standard capacity at the displayed Standard rate."
                            : findComputeVmProviderUi(vm.provider)?.capabilities
                                  .spotPricing === "max-price"
                              ? `The next start uses interruptible Spot capacity, which may be unavailable or stop at any time. Its price is capped at ${findComputeVmProviderUi(vm.provider)?.label}'s live spot price plus some headroom and billed at the cap; ${findComputeVmProviderUi(vm.provider)?.label} stops it if its price rises above the cap.`
                              : "The next start uses interruptible Spot capacity, which may be unavailable or stop at any time.",
                        okText: "Change pricing",
                        onOk: () => changeVmPricing(vm),
                      });
                    } else if (key === "deadline") {
                      setTtlVm(vm);
                    } else if (key === "similar") {
                      openSimilar(vm);
                    } else if (key === "funding") {
                      changeVmFunding(vm);
                    } else if (key === "delete") {
                      setDeleteVmTarget(vm);
                    }
                  },
                }}
              >
                <Button size="small" aria-label={`Manage ${vm.name}`}>
                  Manage <DownOutlined aria-hidden />
                </Button>
              </Dropdown>
            )}
            {!accountMode && (
              <Button size="small" onClick={() => openHostsPage("vms")}>
                Manage account VMs
              </Button>
            )}
          </Flex>
        );
      },
    },
  ];

  const volumeColumns: ColumnsType<ComputeVolume> = [
    {
      title: "Name",
      dataIndex: "name",
      render: (name: string, volume) => (
        <div>
          <Text strong>{name}</Text>
          <br />
          <Text copyable={{ text: volume.id }} type="secondary">
            {volume.id.slice(0, 8)}
          </Text>
        </div>
      ),
    },
    {
      title: "State",
      dataIndex: "state",
      render: (state: string) => <Tag>{state}</Tag>,
    },
    {
      title: "Size",
      render: (_, volume) => `${volume.effective_size_gb} GB`,
    },
    {
      title: "Location",
      render: (_, volume) => volume.zone ?? volume.region,
    },
    {
      title: "Attachment",
      render: (_, volume) => {
        const vmName = volume.attached_vm_id
          ? (rows.find((vm) => vm.id === volume.attached_vm_id)?.name ??
            volume.attached_vm_id.slice(0, 8))
          : undefined;
        return (
          <span>{volumeAttachmentLabel(volume.attachment_state, vmName)}</span>
        );
      },
    },
    {
      title: "Storage",
      render: (_, volume) =>
        `$${(
          volume.effective_size_gb * Number(volume.monthly_price_per_gb)
        ).toFixed(2)}/month · ${volume.funding_mode}`,
    },
    {
      title: "Payer and retention",
      render: (_, volume) => (
        <VolumeFundingDetailsButton
          volume={volume}
          personalApi={
            volume.owner_account_id === accountId
              ? webapp_client.conat_client.hub.compute
              : undefined
          }
        />
      ),
    },
    {
      title: "Actions",
      render: (_, volume) => {
        const attached =
          !!volume.attached_vm_id || volume.attachment_state !== "detached";
        return (
          <Flex gap={4} wrap>
            <VolumeEnlargeButton
              volume={volume}
              onClick={() => setResizeVolumeTarget(volume)}
            />
            <Button size="small" onClick={() => changeVolumeFunding(volume)}>
              Funding
            </Button>
            <VolumeDeleteConfirm
              name={volume.name}
              disabled={attached}
              details={<VolumeFundingStatus volume={volume} />}
              onDelete={() => void deleteVolume(volume)}
            />
          </Flex>
        );
      },
    },
  ];

  return (
    <div
      style={{
        boxSizing: "border-box",
        margin: compact ? undefined : "0 auto",
        maxWidth: compact ? undefined : 1180,
        padding: compact ? 12 : 24,
        width: "100%",
      }}
    >
      <Flex align="center" justify="space-between" gap={12} wrap>
        <div>
          <Flex align="center" gap={4}>
            <Title level={compact ? 5 : 3} style={{ marginBottom: 0 }}>
              <Icon name="server" /> Virtual machines
            </Title>
            <Popover
              trigger="click"
              title="About virtual machines"
              content={
                <Space direction="vertical" size={10} style={{ maxWidth: 430 }}>
                  <Paragraph style={{ marginBottom: 0 }}>
                    VMs run a minimal Ubuntu 24.04 LTS (Windows Server 2022 is
                    available on Google Cloud); CoCalc and other special
                    software are not installed. The login is{" "}
                    <Text code>user</Text>.
                  </Paragraph>
                  <Paragraph style={{ marginBottom: 0 }}>
                    Compute, disks and home volumes are charged to the VM&apos;s
                    funding source and appear in Purchases; they count toward
                    your membership&apos;s spending limits. Running VMs stop
                    when funding is unavailable.
                  </Paragraph>
                  <Paragraph style={{ marginBottom: 0 }}>
                    Connect from a project with the VM&apos;s SSH access, or
                    with the CoCalc CLI. Each provider&apos;s prices, network
                    charges and limits are shown when you create a VM.
                  </Paragraph>
                </Space>
              }
            >
              <Button
                aria-label="Virtual machine help"
                icon={<Icon name="question-circle" />}
                shape="circle"
                size="small"
                type="text"
              />
            </Popover>
          </Flex>
          {!compact && (
            <Paragraph type="secondary" style={{ marginBottom: 12 }}>
              {accountMode ? (
                "Account-owned cloud VMs. Grant one or more projects SSH access without transferring lifecycle or billing authority."
              ) : (
                <>
                  VMs this project can access over SSH. Lifecycle,
                  configuration, and billing are managed from your account{" "}
                  <a
                    href={getHostsPageHref("vms")}
                    onClick={(event) => {
                      event.preventDefault();
                      openHostsPage("vms");
                    }}
                  >
                    Virtual Machines page
                  </a>
                  . Project <Text code>{shortProjectId(projectId)}</Text>.
                </>
              )}
            </Paragraph>
          )}
        </div>
        <Space>
          {projectId && (
            <Button
              icon={<Icon name="book" />}
              onClick={() =>
                openProjectDocs({
                  projectId,
                  slug: "projects/virtual-machines",
                })
              }
            >
              Documentation
            </Button>
          )}
          {accountMode && (
            <Button
              type="primary"
              icon={<Icon name="plus" />}
              onClick={() => {
                setVmInitial(
                  catalog
                    ? defaultVm()
                    : {
                        ...defaultVm(),
                        region: "",
                        zone: "",
                        machine_type: "",
                      },
                );
                setVmCreateError(undefined);
                setVmModalOpen(true);
              }}
            >
              Create VM
            </Button>
          )}
          <Button
            icon={<Icon name="refresh" />}
            loading={loading}
            onClick={() => void load()}
          >
            Refresh
          </Button>
        </Space>
      </Flex>
      {accountMode && <CourseCreditSummary />}
      {error && (
        <Alert
          closable
          showIcon
          type="warning"
          title="Managed compute action failed"
          description={error}
          onClose={() => setError(undefined)}
          style={{ marginBottom: 12 }}
        />
      )}
      {catalogError && (
        <Alert
          showIcon
          type="warning"
          title={
            catalog
              ? "Unable to refresh VM catalog"
              : "Unable to load VM catalog"
          }
          description={
            catalog
              ? "Previously loaded machine choices and prices are still displayed. Retry to refresh them."
              : "Machine choices and prices are unavailable. Some VM and volume controls need the catalog before they can be used."
          }
          action={
            <Button onClick={() => void loadCatalog()}>Retry catalog</Button>
          }
          style={{ marginBottom: 12 }}
        />
      )}
      {catalog?.provider_errors &&
        Object.keys(catalog.provider_errors).length > 0 && (
          <Alert
            showIcon
            type="warning"
            title="Some VM providers are unavailable"
            description={
              <ul style={{ margin: 0, paddingInlineStart: 20 }}>
                {Object.entries(catalog.provider_errors).map(
                  ([provider, message]) => (
                    <li key={provider}>
                      {findManagedComputeProviderCapabilities(provider)
                        ?.label ?? provider}
                      : {message}. Its machines can&apos;t be chosen until this
                      is fixed.
                    </li>
                  ),
                )}
              </ul>
            }
            action={
              <Button onClick={() => void loadCatalog()}>Retry catalog</Button>
            }
            style={{ marginBottom: 12 }}
          />
        )}
      {notice && (
        <Alert
          closable
          showIcon
          type="success"
          title={notice}
          onClose={() => setNotice(undefined)}
          style={{ marginBottom: 12 }}
        />
      )}
      {agentGrants
        .filter(
          (grant) =>
            !grant.metadata?.pending_request &&
            grant.allowed_actions.some((action) =>
              ["availability", "billable", "destructive"].includes(action),
            ),
        )
        .map((grant) => {
          const availabilityScope = hasProjectVmAvailabilityScope(grant);
          const request = grant.metadata?.approved_request;
          return (
            <Alert
              key={grant.grant_id}
              showIcon
              type="info"
              title={
                availabilityScope
                  ? "Codex can start and stop project VMs"
                  : "Codex has temporary VM authority"
              }
              description={
                <Space direction="vertical" size={8}>
                  <Text>
                    {availabilityScope
                      ? "This turn may start and stop existing VMs in this project. Starting a VM incurs its configured price."
                      : `${request?.operation ?? grant.allowed_actions.join(", ")}${request?.vm_id ? ` · resource ${request.vm_id.slice(0, 8)}` : ""}`}
                  </Text>
                  <Text type="secondary">
                    {availabilityScope
                      ? `Current authorization record expires ${new Date(grant.expires_at).toLocaleTimeString()} and is extended only by valid credentials from this turn.`
                      : `Expires ${new Date(grant.expires_at).toLocaleTimeString()}.`}
                  </Text>
                  <Button
                    size="small"
                    onClick={() => void revokeAgentGrant(grant)}
                  >
                    Revoke now
                  </Button>
                </Space>
              }
              style={{ marginBottom: 12 }}
            />
          );
        })}
      <Table<ComputeVm>
        columns={vmColumns}
        dataSource={rows}
        loading={loading && rows.length === 0}
        locale={{
          emptyText: accountMode
            ? "You do not own any virtual machines."
            : "No virtual machines are available to this project.",
        }}
        pagination={false}
        rowKey="id"
        scroll={{ x: 820 }}
        size="small"
      />

      {accountMode && (
        <>
          <Flex
            align="center"
            justify="space-between"
            wrap
            gap={12}
            style={{ marginTop: 28 }}
          >
            <div style={{ flex: "1 1 260px", minWidth: 0 }}>
              <Flex align="center" gap={4}>
                <Title level={4} style={{ marginBottom: 0 }}>
                  Persistent home volumes
                </Title>
                <Popover
                  trigger="click"
                  title="About persistent home volumes"
                  content={
                    <Paragraph style={{ marginBottom: 0, maxWidth: 400 }}>
                      Retained independently from virtual machines. A volume can
                      only be attached at <Text code>/home/user</Text> to a VM
                      from the same provider and location. Select an existing
                      volume or create a new one when creating the VM; changing
                      attachments later is not yet supported.
                    </Paragraph>
                  }
                >
                  <Button
                    aria-label="Persistent volume help"
                    icon={<Icon name="question-circle" />}
                    shape="circle"
                    size="small"
                    type="text"
                  />
                </Popover>
              </Flex>
            </div>
            <Button
              icon={<Icon name="plus" />}
              disabled={!catalog}
              onClick={() => setVolumeModalOpen(true)}
            >
              Create volume
            </Button>
          </Flex>
          <Table<ComputeVolume>
            columns={volumeColumns}
            dataSource={volumes}
            loading={loading && volumes.length === 0}
            locale={{
              emptyText: "You do not own any persistent volumes.",
            }}
            pagination={false}
            rowKey="id"
            scroll={{ x: 850 }}
            size="small"
            style={{ marginTop: 12 }}
          />
          <KeptCloudHomes
            api={webapp_client.conat_client.hub.compute}
            browserId={webapp_client.browser_id}
            refreshKey={keptHomesRefresh}
            runFreshAuthAction={runFreshAuthAction}
            newIdempotencyKey={uuid}
          />
        </>
      )}

      <ComputeVmDeleteDialog
        vm={deleteVmTarget}
        onCancel={() => setDeleteVmTarget(undefined)}
        onDelete={(cloudHome) =>
          deleteVmTarget ? deleteVm(deleteVmTarget, cloudHome) : undefined
        }
      />

      <CliInstallHint />

      {accountMode && vmInitial && (
        <VmCreateModal
          open={vmModalOpen}
          project_id={projectId}
          catalog={catalog ?? VM_PREVIEW_CATALOG}
          catalogLoading={!catalog && catalogLoading}
          onRetryCatalog={() => void loadCatalog()}
          creationUnavailable={
            !catalog
              ? "We could not load machine choices, funding options, and prices. This does not indicate whether dedicated VMs are enabled. You can inspect the form and retry loading the catalog."
              : undefined
          }
          volumes={volumes}
          initial={vmInitial}
          projectSshPublicKey={projectSshPublicKey}
          connectedProjects={connectedProjects}
          sshKeys={sshKeys}
          saving={saving}
          error={vmCreateError}
          preferredR2Region={preferredR2Region}
          onGenerateProjectSshKey={generateProjectSshKey}
          onCancel={() => {
            setVmModalOpen(false);
            setVmCreateError(undefined);
          }}
          onCreate={createVm}
        />
      )}
      {accountMode && catalog && (
        <VolumeCreateModal
          open={volumeModalOpen}
          project_id={projectId}
          catalog={catalog}
          saving={saving}
          onCancel={() => setVolumeModalOpen(false)}
          onCreate={createVolume}
        />
      )}
      <VmTtlModal
        vm={ttlVm}
        saving={saving}
        onCancel={() => setTtlVm(undefined)}
        onSave={saveVmTtl}
      />
      {catalog && (
        <VmMachineTypeModal
          vm={machineTypeVm}
          catalog={catalog}
          saving={saving}
          error={machineTypeError}
          onCancel={() => {
            setMachineTypeVm(undefined);
            setMachineTypeError(undefined);
          }}
          onSave={saveVmMachineType}
        />
      )}
      {catalog && (
        <VmStartModal
          vm={startVm}
          catalog={catalog}
          onCancel={() => setStartVm(undefined)}
          onStart={async (vm, stopAfterMinutes, bootDiskGb) => {
            const started =
              bootDiskGb === undefined
                ? await setVmRunning(vm, true, stopAfterMinutes)
                : await setVmRunning(vm, true, stopAfterMinutes, bootDiskGb);
            if (started) setStartVm(undefined);
            return started;
          }}
        />
      )}
      <VmStopScheduleModal
        vm={stopScheduleVm}
        onCancel={() => setStopScheduleVm(undefined)}
        onSave={async (vm, stopAfterMinutes) => {
          const saved = await saveVmStopSchedule(vm, stopAfterMinutes);
          if (saved) setStopScheduleVm(undefined);
          return saved;
        }}
      />
      {catalog && (
        <VolumeResizeModal
          sponsoredHomeVolumes={catalog?.sponsored_home_volumes}
          volume={resizeVolumeTarget}
          maxSizeGb={catalog.limits.max_volume_gb}
          saving={saving}
          onCancel={() => setResizeVolumeTarget(undefined)}
          onResize={resizeVolume}
        />
      )}
      <FreshAuthModal {...freshAuthModalProps} />
      <VmDetailsModal
        open={detailsOpen}
        vm={
          detailsVm && (rows.find((vm) => vm.id === detailsVm.id) ?? detailsVm)
        }
        accountId={accountId}
        homeVolume={
          detailsVm?.home_volume_id
            ? volumesById.get(detailsVm.home_volume_id)
            : undefined
        }
        onClose={() => setDetailsOpen(false)}
      />
      <VmAccessModal
        vm={accessVm}
        access={projectAccess}
        sshKeys={directSshKeys}
        loadingKeys={loadingDirectSshKeys}
        saving={saving}
        onClose={() => setAccessVm(undefined)}
        onGrant={grantProjectAccess}
        onRevoke={revokeProjectAccess}
        onAddSshKey={addDirectSshKey}
        onRevokeSshKey={revokeDirectSshKey}
      />
    </div>
  );
}
