/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Google Cloud managed compute: a dedicated VPC with flow-logged regional
// subnetworks and firewall lockdown, reserved Standard Tier addresses, zonal
// persistent disks, and Cloud Monitoring egress metering.

import { GcpProvider, type HostRuntime, type HostSpec } from "@cocalc/cloud";
import { GoogleAuth } from "google-auth-library";
import {
  AddressesClient,
  DisksClient,
  FirewallsClient,
  InstancesClient,
  RegionOperationsClient,
  SubnetworksClient,
  ZoneOperationsClient,
} from "@google-cloud/compute";
import { getProviderContext } from "@cocalc/server/cloud/provider-context";
import { getGcpAcceleratorImage } from "@cocalc/server/cloud/host-util";
import {
  gcpCpuCountForMachineType,
  gcpMemoryGiBForMachineType,
} from "@cocalc/util/project-host-pricing";
import { MANAGED_COMPUTE_PROVIDER_CAPABILITIES } from "@cocalc/util/compute-vm-providers";
import { hasNotFoundCode } from "@cocalc/cloud/provider-errors";
import { getComputeVmConfig, type ComputeVmConfig } from "../config";
import type { ComputeVmRow, ComputeVolumeRow } from "../types";
import { assertComputeVmSecurity } from "../security";
import { regionFromComputeZone } from "../placement";
import { getComputeVolumeById } from "../volume-db";
import {
  managedComputeVmProviderPrefix,
  computeDeploymentNamespace,
} from "../resource-names";
import {
  isProviderNotFound,
  managedVmBootstrapScript,
  managedWindowsSshKeysScript,
  managedWindowsVmBootstrapScript,
  runProviderComputeWindowsPowerShell,
  runtimeFor,
  specFor,
} from "../provider";
import type {
  ManagedComputeInstanceStatus,
  ManagedComputeProviderAdapter,
  ProviderInventory,
  ProviderInventoryRequest,
} from "./types";

const gcpProvider = new GcpProvider();
let networkSecurityCheck: { key: string; checked_at: number } | undefined;
let subnetInventoryCache:
  | {
      key: string;
      checked_at: number;
      subnets: Map<string, string>;
    }
  | undefined;
const NETWORK_CACHE_MS = 60_000;
const REQUIRED_NON_PUBLIC_IPV4_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "199.36.153.4/30",
  "199.36.153.8/30",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

export function requireGcpZone(
  resource: ComputeVmRow | ComputeVolumeRow,
): string {
  if (resource.provider !== "gcp") {
    throw new Error(
      `managed compute resource '${resource.id}' is not a GCP resource`,
    );
  }
  if (!resource.zone) {
    throw new Error(
      `managed compute GCP resource '${resource.id}' has no zone`,
    );
  }
  return resource.zone;
}

function gcpClientOptions(config: ComputeVmConfig) {
  if (!config.gcp_service_account_json || !config.gcp_project_id) {
    throw new Error("managed compute GCP credentials are not configured");
  }
  return {
    options: { credentials: JSON.parse(config.gcp_service_account_json) },
    project: config.gcp_project_id,
  };
}

async function waitForRegionalOperation(opts: {
  response: any;
  config: ComputeVmConfig;
  region: string;
}) {
  let operation = opts.response?.latestResponse ?? opts.response;
  if (!operation?.name) return;
  const { options, project } = gcpClientOptions(opts.config);
  const client = new RegionOperationsClient(options);
  while (`${operation.status ?? ""}` !== "DONE") {
    [operation] = await client.wait({
      operation: operation.name,
      project,
      region: opts.region,
    });
  }
  if (operation.error?.errors?.length) {
    throw new Error(
      `GCP regional operation failed: ${JSON.stringify(operation.error.errors)}`,
    );
  }
}

async function waitForZonalOperation(opts: {
  response: any;
  config: ComputeVmConfig;
  zone: string;
}) {
  let operation = opts.response?.latestResponse ?? opts.response;
  if (!operation?.name) return;
  const { options, project } = gcpClientOptions(opts.config);
  const client = new ZoneOperationsClient(options);
  while (`${operation.status ?? ""}` !== "DONE") {
    [operation] = await client.wait({
      operation: operation.name,
      project,
      zone: opts.zone,
    });
  }
  if (operation.error?.errors?.length) {
    throw new Error(
      `GCP zonal operation failed: ${JSON.stringify(operation.error.errors)}`,
    );
  }
}

function includesRanges(rule: any, expected: string[]): boolean {
  const actual = new Set((rule.destinationRanges ?? []).map(String));
  return expected.every((range) => actual.has(range));
}

function hasExactRanges(actualValues: unknown, expected: string[]): boolean {
  const actual = Array.isArray(actualValues)
    ? new Set(actualValues.map(String))
    : new Set<string>();
  return (
    actual.size === expected.length &&
    expected.every((value) => actual.has(value))
  );
}

function hasExactTcpPorts(rule: any, ports: string[]): boolean {
  return (
    Array.isArray(rule.allowed) &&
    rule.allowed.length === 1 &&
    `${rule.allowed[0]?.IPProtocol ?? ""}` === "tcp" &&
    hasExactRanges(rule.allowed[0]?.ports, ports)
  );
}

function allowsProtocol(rule: any, protocol: string, port?: string): boolean {
  return (rule.allowed ?? []).some((entry: any) => {
    if (`${entry.IPProtocol ?? ""}` !== protocol) return false;
    return port == null || (entry.ports ?? []).map(String).includes(port);
  });
}

function deniesAll(rule: any): boolean {
  return (rule.denied ?? []).some(
    (entry: any) => `${entry.IPProtocol ?? ""}` === "all",
  );
}

function normalizeResourceUri(value: unknown): string {
  return `${value ?? ""}`.replace(/^https:\/\/[^/]+\/compute\/v1\//, "");
}

function configuredNetworkName(config: ComputeVmConfig): string | undefined {
  return config.gcp_network?.match(
    /^projects\/[^/]+\/global\/networks\/([^/]+)$/,
  )?.[1];
}

export function regionalComputeSubnetworks(
  config: ComputeVmConfig,
  observed: Array<{ regionPath?: string; subnet: any }>,
): Map<string, string> {
  if (!config.gcp_project_id || !config.gcp_network) {
    throw new Error("managed compute dedicated GCP network is not configured");
  }
  const networkName = configuredNetworkName(config);
  if (!networkName) {
    throw new Error("managed compute GCP network URI is invalid");
  }
  const subnets = new Map<string, string>();
  for (const { regionPath, subnet } of observed) {
    if (normalizeResourceUri(subnet.network) !== config.gcp_network) continue;
    if (subnet.purpose && subnet.purpose !== "PRIVATE") continue;
    const region =
      normalizeResourceUri(subnet.region).split("/").pop() ||
      `${regionPath ?? ""}`.split("/").pop();
    if (!region || subnet.name !== `${networkName}-${region}`) continue;
    if (subnet.enableFlowLogs !== true && subnet.logConfig?.enable !== true) {
      throw new Error(
        `managed compute subnetwork '${subnet.name}' must have VPC Flow Logs enabled`,
      );
    }
    if (subnets.has(region)) {
      throw new Error(
        `managed compute has multiple configured subnetworks in ${region}`,
      );
    }
    subnets.set(
      region,
      `projects/${config.gcp_project_id}/regions/${region}/subnetworks/${subnet.name}`,
    );
  }
  if (!subnets.size) {
    throw new Error(
      `managed compute network '${networkName}' has no flow-log-enabled regional subnetworks`,
    );
  }
  return subnets;
}

async function discoverProviderComputeSubnetworks(
  config: ComputeVmConfig,
): Promise<Map<string, string> | undefined> {
  if (config.staging_legacy_provider) return undefined;
  if (
    !config.gcp_service_account_json ||
    !config.gcp_project_id ||
    !config.gcp_network
  ) {
    throw new Error("managed compute dedicated GCP network is not configured");
  }
  if (!configuredNetworkName(config)) {
    throw new Error("managed compute GCP network URI is invalid");
  }
  const key = `${config.gcp_project_id}:${config.gcp_network}`;
  if (
    subnetInventoryCache?.key === key &&
    Date.now() - subnetInventoryCache.checked_at < NETWORK_CACHE_MS
  ) {
    return new Map(subnetInventoryCache.subnets);
  }
  const client = new SubnetworksClient({
    credentials: JSON.parse(config.gcp_service_account_json),
  });
  const observed: Array<{ regionPath?: string; subnet: any }> = [];
  for await (const [regionPath, scoped] of client.aggregatedListAsync({
    project: config.gcp_project_id,
  })) {
    for (const subnet of scoped.subnetworks ?? []) {
      observed.push({ regionPath, subnet });
    }
  }
  const subnets = regionalComputeSubnetworks(config, observed);
  subnetInventoryCache = { key, checked_at: Date.now(), subnets };
  return new Map(subnets);
}

export async function getProviderComputeRegions(): Promise<
  Set<string> | undefined
> {
  const config = await getComputeVmConfig();
  const subnets = await discoverProviderComputeSubnetworks(config);
  return subnets == null ? undefined : new Set(subnets.keys());
}

export async function requireProviderComputeSubnetwork(
  zone: string,
): Promise<string | undefined> {
  const config = await getComputeVmConfig();
  const subnets = await discoverProviderComputeSubnetworks(config);
  if (subnets == null) return undefined;
  const region = regionFromComputeZone(zone);
  const subnet = subnets.get(region);
  if (!subnet) {
    throw new Error(
      `managed compute has no configured regional subnetwork for zone '${zone}'`,
    );
  }
  return subnet;
}

async function assertProviderComputeNetworkSecurity(config: ComputeVmConfig) {
  if (config.staging_legacy_provider) return;
  if (
    !config.gcp_service_account_json ||
    !config.gcp_project_id ||
    !config.gcp_network
  ) {
    throw new Error("managed compute dedicated GCP network is not configured");
  }
  const key = `${config.gcp_project_id}:${config.gcp_network}:${config.gcp_network_tag}`;
  if (
    networkSecurityCheck?.key === key &&
    Date.now() - networkSecurityCheck.checked_at < 5 * 60_000
  ) {
    return;
  }
  const client = new FirewallsClient({
    credentials: JSON.parse(config.gcp_service_account_json),
  });
  const rules = new Map<string, any>();
  for await (const rule of client.listAsync({
    project: config.gcp_project_id,
  })) {
    if (rule.name) rules.set(rule.name, rule);
  }
  const required = [
    "cocalc-compute-ssh",
    "cocalc-compute-https",
    "cocalc-compute-metadata",
    "cocalc-compute-deny-private",
    "cocalc-compute-public-egress",
  ];
  for (const name of required) {
    const rule = rules.get(name);
    if (!rule || rule.disabled === true) {
      throw new Error(
        `managed compute firewall rule '${name}' is missing or disabled`,
      );
    }
    if (!(rule.targetTags ?? []).includes(config.gcp_network_tag)) {
      throw new Error(
        `managed compute firewall rule '${name}' has the wrong target tag`,
      );
    }
    if (normalizeResourceUri(rule.network) !== config.gcp_network) {
      throw new Error(
        `managed compute firewall rule '${name}' is on the wrong network`,
      );
    }
  }
  const deny = rules.get("cocalc-compute-deny-private");
  const metadata = rules.get("cocalc-compute-metadata");
  const publicEgress = rules.get("cocalc-compute-public-egress");
  if (
    deny.direction !== "EGRESS" ||
    !deniesAll(deny) ||
    !includesRanges(deny, REQUIRED_NON_PUBLIC_IPV4_RANGES)
  ) {
    throw new Error("managed compute private-egress deny rule is invalid");
  }
  if (
    metadata.direction !== "EGRESS" ||
    !allowsProtocol(metadata, "all") ||
    !includesRanges(metadata, ["169.254.169.254/32"])
  ) {
    throw new Error("managed compute metadata egress rule is invalid");
  }
  if (
    publicEgress.direction !== "EGRESS" ||
    !allowsProtocol(publicEgress, "all") ||
    !includesRanges(publicEgress, ["0.0.0.0/0"])
  ) {
    throw new Error("managed compute public-egress rule is invalid");
  }
  if (
    Number(metadata.priority) >= Number(deny.priority) ||
    Number(deny.priority) >= Number(publicEgress.priority)
  ) {
    throw new Error("managed compute egress firewall priorities are invalid");
  }
  const ssh = rules.get("cocalc-compute-ssh");
  if (
    ssh.direction !== "INGRESS" ||
    !hasExactTcpPorts(ssh, ["22"]) ||
    !hasExactRanges(ssh.sourceRanges, ["0.0.0.0/0"])
  ) {
    throw new Error("managed compute SSH ingress rule is invalid");
  }
  const https = rules.get("cocalc-compute-https");
  if (
    https.direction !== "INGRESS" ||
    !hasExactTcpPorts(https, ["443"]) ||
    !hasExactRanges(https.sourceRanges, ["0.0.0.0/0"])
  ) {
    throw new Error("managed compute HTTPS ingress rule is invalid");
  }
  for (const [name, rule] of rules) {
    if (name === "cocalc-compute-ssh" || name === "cocalc-compute-https") {
      continue;
    }
    if (
      rule.direction === "INGRESS" &&
      rule.disabled !== true &&
      (rule.targetTags ?? []).includes(config.gcp_network_tag) &&
      (rule.allowed ?? []).length > 0 &&
      (!rule.sourceRanges?.length || rule.sourceRanges.includes("0.0.0.0/0"))
    ) {
      throw new Error(
        `unexpected public ingress firewall rule '${name}' targets managed compute`,
      );
    }
  }
  networkSecurityCheck = { key, checked_at: Date.now() };
}

async function getGcpContext() {
  const config = await getComputeVmConfig();
  if (config.gcp_service_account_json) {
    return {
      config,
      creds: {
        service_account_json: config.gcp_service_account_json,
        // Production intentionally resolves to the legacy "cocalc-vm"
        // prefix so existing provider resources keep their original names.
        prefix: managedComputeVmProviderPrefix(config.environment).replace(
          /-$/,
          "",
        ),
      },
    };
  }
  if (config.staging_legacy_provider) {
    const { creds } = await getProviderContext("gcp");
    return { config, creds };
  }
  throw new Error(
    "managed compute VM provider credentials are not configured for this environment",
  );
}

async function getGcpPublicEgressBytes(opts: {
  vm: ComputeVmRow;
  start: Date;
  end: Date;
}): Promise<number> {
  const instanceId = gcpInstanceIdForEgress(opts.vm);
  if (instanceId == null) return 0;
  const config = await getComputeVmConfig();
  if (!config.gcp_service_account_json || !config.gcp_project_id) {
    throw new Error(
      "managed compute egress metering credentials are not configured",
    );
  }
  const auth = new GoogleAuth({
    credentials: JSON.parse(config.gcp_service_account_json),
    scopes: ["https://www.googleapis.com/auth/monitoring.read"],
  });
  const client = await auth.getClient();
  const token = await client.getAccessToken();
  const headers = { Authorization: `Bearer ${token.token ?? token}` };
  let pageToken = "";
  let bytes = 0;
  do {
    const url = new URL(
      `https://monitoring.googleapis.com/v3/projects/${config.gcp_project_id}/timeSeries`,
    );
    url.searchParams.set(
      "filter",
      [
        'metric.type="networking.googleapis.com/vm_flow/egress_bytes_count"',
        `resource.labels.instance_id="${instanceId}"`,
        'metric.labels.remote_location_type="EXTERNAL"',
      ].join(" AND "),
    );
    url.searchParams.set("interval.startTime", opts.start.toISOString());
    url.searchParams.set("interval.endTime", opts.end.toISOString());
    url.searchParams.set("view", "FULL");
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers });
    if (!response.ok) {
      throw new Error(
        `failed to query managed compute public egress: HTTP ${response.status} ${await response.text()}`,
      );
    }
    const payload: any = await response.json();
    for (const series of payload.timeSeries ?? []) {
      for (const point of series.points ?? []) {
        const value = Number(
          point?.value?.int64Value ?? point?.value?.doubleValue ?? 0,
        );
        if (Number.isFinite(value) && value > 0) bytes += value;
      }
    }
    pageToken = `${payload.nextPageToken ?? ""}`;
  } while (pageToken);
  return Math.floor(bytes);
}

export function gcpInstanceIdForEgress(vm: ComputeVmRow): string | undefined {
  const instanceId = `${vm.metadata?.runtime?.gcp_instance_id ?? ""}`.trim();
  if (instanceId) return instanceId;
  if (vm.deleted_at && !vm.ready_at) return undefined;
  throw new Error(`compute VM '${vm.id}' has no GCP numeric instance id`);
}

export function gcpCredsProject(creds: any): string | undefined {
  try {
    if (creds?.service_account_json) {
      return JSON.parse(creds.service_account_json).project_id || undefined;
    }
  } catch {
    return undefined;
  }
  return creds?.project_id || creds?.projectId || undefined;
}

// Without a repair or a suspension: such a VM neither runs nor has it stopped.
const GCP_INSTANCE_STATUS = new Map<string, ManagedComputeInstanceStatus>([
  ["PENDING", "starting"],
  ["PROVISIONING", "starting"],
  ["STAGING", "starting"],
  ["RUNNING", "running"],
  ["PENDING_STOP", "stopping"],
  ["STOPPING", "stopping"],
  ["DEPROVISIONING", "stopping"],
  ["STOPPED", "stopped"],
  ["TERMINATED", "stopped"],
]);

// A GCP instance's id is its name, unique per zone: it is read in the zone
// the create was sent to (an aggregated listing could skip an unreachable
// zone and read as "none"). Only the API's own not-found is "none".
export async function findGcpInstanceIdByName(
  name: string,
  scope: { region: string; zone?: string | null },
  creds: any,
): Promise<string | undefined> {
  // (a create recorded without a zone cannot be looked up: a failure,
  // which alerts and is retried, never "none")
  if (!scope.zone) {
    throw new Error(`a GCP instance lookup of '${name}' needs its zone`);
  }
  try {
    const instance = await gcpProvider.getInstance(
      { provider: "gcp", instance_id: name, zone: scope.zone } as HostRuntime,
      creds,
    );
    if (!instance) {
      throw new Error(`GCP returned no instance for '${name}'`);
    }
    return name;
  } catch (err) {
    if (hasNotFoundCode(err)) return undefined;
    throw err;
  }
}

async function listGcpInventory(
  opts: ProviderInventoryRequest,
): Promise<ProviderInventory | undefined> {
  const { config } = opts;
  if (
    !opts.providers.has("gcp") ||
    !config.gcp_service_account_json ||
    !config.gcp_project_id
  ) {
    return undefined;
  }
  const inventory: ProviderInventory = {
    instances: [],
    disks: [],
    addresses: [],
    observed: false,
  };
  const { creds } = await getGcpContext();
  for (const instance of await gcpProvider.listInstances(creds, {
    namePrefix: "cocalc-",
  })) {
    if (!opts.includeVmName(instance.name)) continue;
    inventory.instances.push({
      provider: "gcp",
      instance_id: instance.instance_id,
      name: instance.name,
      status: instance.status,
      zone: instance.zone,
    });
  }
  const client = new DisksClient({
    credentials: JSON.parse(config.gcp_service_account_json),
  });
  for await (const [zonePath, scoped] of client.aggregatedListAsync({
    project: config.gcp_project_id,
  })) {
    const zone = `${zonePath ?? ""}`.split("/").pop();
    for (const disk of scoped.disks ?? []) {
      if (opts.includeDiskName(disk.name ?? undefined)) {
        inventory.disks.push({
          provider: "gcp",
          id: `${disk.name}`,
          name: `${disk.name}`,
          zone,
        });
      }
    }
  }
  const addressClient = new AddressesClient({
    credentials: JSON.parse(config.gcp_service_account_json),
  });
  for await (const [regionPath, scoped] of addressClient.aggregatedListAsync({
    project: config.gcp_project_id,
  })) {
    const region = `${regionPath ?? ""}`.split("/").pop();
    for (const address of scoped.addresses ?? []) {
      if (
        opts.includeAddress({
          name: address.name ?? undefined,
          id: `${address.name ?? ""}`,
        })
      ) {
        inventory.addresses.push({
          provider: "gcp",
          id: `${address.name}`,
          name: `${address.name}`,
          ip: address.address ?? undefined,
          region,
        });
      }
    }
  }
  inventory.observed = true;
  return inventory;
}

function gcpPublicAddressName(vm: ComputeVmRow): string {
  return (
    `${vm.public_address_id ?? ""}`.trim() ||
    `${vm.metadata?.provider_instance_name ?? vm.provider_instance_id}-ip`.slice(
      0,
      63,
    )
  );
}

async function ensureGcpPublicAddress(
  vm: ComputeVmRow,
): Promise<{ id: string; ip: string }> {
  const config = await getComputeVmConfig();
  const { options, project } = gcpClientOptions(config);
  const client = new AddressesClient(options);
  const id = gcpPublicAddressName(vm);
  let address: any;
  try {
    [address] = await client.get({ project, region: vm.region, address: id });
  } catch (err) {
    if (!isProviderNotFound(err)) throw err;
    const [operation] = await client.insert({
      project,
      region: vm.region,
      addressResource: {
        name: id,
        addressType: "EXTERNAL",
        networkTier: "STANDARD",
        labels: {
          ...(computeDeploymentNamespace()
            ? { "cocalc-bay-deployment": computeDeploymentNamespace()! }
            : {}),
          "managed-by": "cocalc-compute",
          "logical-vm": vm.id.replaceAll("-", "").slice(0, 40),
          owner: vm.owner_account_id.replaceAll("-", "").slice(0, 40),
          environment: config.environment,
        },
      },
    });
    await waitForRegionalOperation({
      response: operation,
      config,
      region: vm.region,
    });
    [address] = await client.get({ project, region: vm.region, address: id });
  }
  const ip = `${address?.address ?? ""}`.trim();
  if (!ip) throw new Error(`GCP address '${id}' has no IPv4 value`);
  if (`${address?.networkTier ?? ""}` !== "STANDARD") {
    throw new Error(`GCP address '${id}' is not Standard Tier`);
  }
  return { id, ip };
}

async function ensureGcpPublicAddressAttached(vm: ComputeVmRow): Promise<void> {
  if (!vm.public_ip) throw new Error("managed compute public IP is missing");
  if (!vm.zone) throw new Error("GCP managed compute VM zone is missing");
  const config = await getComputeVmConfig();
  const { options, project } = gcpClientOptions(config);
  const client = new InstancesClient(options);
  let instance: any;
  try {
    [instance] = await client.get({
      project,
      zone: vm.zone,
      instance: vm.provider_instance_id,
    });
  } catch (err) {
    if (isProviderNotFound(err)) return;
    throw err;
  }
  const nic = instance?.networkInterfaces?.[0];
  const access = nic?.accessConfigs?.[0];
  if (`${access?.natIP ?? ""}` === vm.public_ip) return;
  if (access?.name) {
    const [operation] = await client.deleteAccessConfig({
      project,
      zone: vm.zone,
      instance: vm.provider_instance_id,
      networkInterface: `${nic?.name ?? "nic0"}`,
      accessConfig: `${access.name}`,
    });
    await waitForZonalOperation({ response: operation, config, zone: vm.zone });
  }
  const [operation] = await client.addAccessConfig({
    project,
    zone: vm.zone,
    instance: vm.provider_instance_id,
    networkInterface: `${nic?.name ?? "nic0"}`,
    accessConfigResource: {
      name: "External NAT",
      type: "ONE_TO_ONE_NAT",
      networkTier: "STANDARD",
      natIP: vm.public_ip,
    },
  });
  await waitForZonalOperation({ response: operation, config, zone: vm.zone });
}

async function releaseGcpPublicAddress(vm: ComputeVmRow): Promise<void> {
  const config = await getComputeVmConfig();
  const { options, project } = gcpClientOptions(config);
  if (vm.zone) {
    const instances = new InstancesClient(options);
    try {
      const [instance] = await instances.get({
        project,
        zone: vm.zone,
        instance: vm.provider_instance_id,
      });
      const nic = instance?.networkInterfaces?.[0];
      const access = nic?.accessConfigs?.[0];
      if (access?.name) {
        const [operation] = await instances.deleteAccessConfig({
          project,
          zone: vm.zone,
          instance: vm.provider_instance_id,
          networkInterface: `${nic?.name ?? "nic0"}`,
          accessConfig: `${access.name}`,
        });
        await waitForZonalOperation({
          response: operation,
          config,
          zone: vm.zone,
        });
      }
    } catch (err) {
      if (!isProviderNotFound(err)) throw err;
    }
  }
  const id = `${vm.public_address_id ?? ""}`.trim();
  if (!id) return;
  const addresses = new AddressesClient(options);
  try {
    const [operation] = await addresses.delete({
      project,
      region: vm.region,
      address: id,
    });
    await waitForRegionalOperation({
      response: operation,
      config,
      region: vm.region,
    });
  } catch (err) {
    if (!isProviderNotFound(err)) throw err;
  }
}

async function ensureGcpSshAccess(
  vm: ComputeVmRow,
  creds: any,
  controller: { publicKey: string; privateKeyPath: string },
): Promise<void> {
  if ((vm.operating_system ?? "linux") === "windows") {
    const providerVm: ComputeVmRow = {
      ...vm,
      metadata: {
        ...vm.metadata,
        ssh_public_keys: Array.from(
          new Set([
            ...(vm.metadata?.ssh_public_keys ?? []),
            ...(vm.metadata?.project_ssh_public_keys ?? []),
            controller.publicKey,
          ]),
        ),
      },
    };
    const runtime = runtimeFor(providerVm);
    runtime.metadata = {
      ...(runtime.metadata ?? {}),
      startup_script: managedWindowsVmBootstrapScript(providerVm),
      startup_script_metadata_key: "windows-startup-script-ps1",
    };
    // Persist the same key set that is applied below. Otherwise the next boot
    // would run stale instance metadata and overwrite authorized_keys.
    await gcpProvider.ensureStartupScript(runtime, creds);
    await runProviderComputeWindowsPowerShell(
      providerVm,
      managedWindowsSshKeysScript([
        providerVm.ssh_public_key,
        ...(providerVm.metadata?.ssh_public_keys ?? []),
      ]),
      controller,
    );
    return;
  }
  const volume = vm.home_volume_id
    ? await getComputeVolumeById(vm.home_volume_id)
    : undefined;
  if (vm.home_volume_id && !volume) {
    throw new Error(
      `managed compute home volume '${vm.home_volume_id}' not found`,
    );
  }
  const providerVm: ComputeVmRow = {
    ...vm,
    metadata: {
      ...vm.metadata,
      ssh_public_keys: Array.from(
        new Set([
          ...(vm.metadata?.ssh_public_keys ?? []),
          ...(vm.metadata?.project_ssh_public_keys ?? []),
          controller.publicKey,
        ]),
      ),
      replace_managed_ssh_keys: true,
    },
  };
  const runtime = runtimeFor(providerVm);
  runtime.metadata = {
    ...(runtime.metadata ?? {}),
    // GCP runs this script again after every boot. Keep its embedded key set
    // synchronized so it cannot overwrite newly delegated project keys with
    // the keys that existed only when the VM was first provisioned.
    startup_script: managedVmBootstrapScript(providerVm, volume),
  };
  await gcpProvider.ensureSshAccess(runtime, creds);
}

async function detachGcpHomeVolume(
  vm: ComputeVmRow,
  volume: ComputeVolumeRow,
  config: ComputeVmConfig,
): Promise<void> {
  const { options, project } = gcpClientOptions(config);
  const zone = requireGcpZone(vm);
  const instances = new InstancesClient(options);
  let instance;
  try {
    [instance] = await instances.get({
      project,
      zone,
      instance: vm.provider_instance_id,
    });
  } catch (err) {
    if (hasNotFoundCode(err)) return;
    throw err;
  }
  if (instance.status !== "TERMINATED")
    throw new Error("GCP VM is not stopped for volume detach");
  const suffix = `/projects/${project}/zones/${zone}/disks/${volume.provider_disk_id}`;
  const disks = (instance.disks ?? []).filter((d) =>
    d.source?.endsWith(suffix),
  );
  if (!disks.length) return;
  if (disks.length !== 1 || disks[0].boot || !disks[0].deviceName)
    throw new Error("GCP home disk attachment is ambiguous");
  const [operation] = await instances.detachDisk({
    project,
    zone,
    instance: vm.provider_instance_id,
    deviceName: disks[0].deviceName,
  });
  await waitForZonalOperation({ response: operation, config, zone });
}

export const gcpComputeProviderAdapter: ManagedComputeProviderAdapter = {
  id: "gcp",
  capabilities: MANAGED_COMPUTE_PROVIDER_CAPABILITIES.gcp,
  cloud: gcpProvider,

  getContext: async () => await getGcpContext(),

  machineCpuCount: (machineType) => gcpCpuCountForMachineType(machineType),
  machineMemoryGiB: (machineType) => gcpMemoryGiBForMachineType(machineType),
  specTags: (config) => [config.gcp_network_tag],
  specMetadata: (vm) =>
    (vm.operating_system ?? "linux") === "windows"
      ? {
          source_image_project: "windows-cloud",
          source_image_family: "windows-2022",
          instance_metadata: {
            "enable-windows-ssh": "TRUE",
            "sysprep-specialize-script-cmd":
              "googet -noconfirm=true install google-compute-engine-ssh",
            "windows-startup-script-ps1": managedWindowsVmBootstrapScript(vm),
          },
        }
      : {
          source_image_project: "ubuntu-os-cloud",
          source_image_family:
            vm.architecture === "arm64"
              ? "ubuntu-2404-lts-arm64"
              : "ubuntu-2404-lts-amd64",
        },
  resolveSpec: async (vm, managed): Promise<HostSpec> => {
    if (!managed.gpu) return managed;
    const image = await getGcpAcceleratorImage(vm.machine_type, {
      ubuntuVersion: 2404,
    });
    return {
      ...managed,
      metadata: {
        ...(managed.metadata ?? {}),
        source_image_project: image.project,
        source_image_family: image.family,
      },
    };
  },
  runtimeMetadata: () => ({}),
  bootstrapSshKeysScript: (
    encodedKeys,
  ) => `printf '%s' '${encodedKeys}' | base64 -d >/home/user/.ssh/authorized_keys
chown user:user /home/user/.ssh/authorized_keys
chmod 0600 /home/user/.ssh/authorized_keys
`,
  bootstrapSshHostIdentityScript: () => "",
  homeVolumeDevicePath: (volume) =>
    `/dev/disk/by-id/google-${volume.provider_disk_id}`,

  instanceStatus: ({ status }) => GCP_INSTANCE_STATUS.get(`${status}`),
  resolveSubnetwork: async (vm) =>
    await requireProviderComputeSubnetwork(requireGcpZone(vm)),
  assertNetworkSecurity: async (config) =>
    await assertProviderComputeNetworkSecurity(config),
  assertInstanceSecurity: async (_vm, instance, config, subnetwork) => {
    assertComputeVmSecurity(instance, config, subnetwork);
  },
  deleteVm: async (runtime: HostRuntime, creds, assertGone) => {
    await gcpProvider.deleteHost(runtime, creds, { preserveDataDisk: true });
    await assertGone();
    await gcpProvider.deletePersistentBootDisk(runtime, creds);
  },
  setMachineType: async (runtime, machineType, creds) => {
    if (!gcpProvider.setMachineType) {
      throw new Error("GCP machine type changes are unavailable");
    }
    await gcpProvider.setMachineType(runtime, machineType, creds);
  },
  setPricingModel: async (runtime, pricingModel, creds) => {
    await gcpProvider.setPricingModel(runtime, pricingModel, creds);
  },
  findInstanceIdByName: findGcpInstanceIdByName,
  instanceExists: async (instanceId, scope, creds) =>
    (await findGcpInstanceIdByName(instanceId, scope, creds)) === instanceId,
  instanceNamesUniquePer: "zone",
  scopeAccount: gcpCredsProject,
  ensureSshAccess: ensureGcpSshAccess,

  ensurePublicAddress: ensureGcpPublicAddress,
  ensurePublicAddressAttached: ensureGcpPublicAddressAttached,
  releasePublicAddress: releaseGcpPublicAddress,

  probeSpot: async (vm) => {
    const { config, creds } = await getGcpContext();
    const subnetwork = await requireProviderComputeSubnetwork(
      requireGcpZone(vm),
    );
    return await gcpProvider.probeSpotAvailability(
      specFor(vm, config, subnetwork, "spot"),
      creds,
      {
        stableForMs: 10_000,
      },
    );
  },

  publicEgressBytes: getGcpPublicEgressBytes,

  volumes: {
    ensure: async (volume, spec, creds) => {
      if (volume.disk_type !== "balanced") {
        throw new Error(
          `managed GCP volume '${volume.id}' has invalid disk type '${volume.disk_type}'`,
        );
      }
      return await gcpProvider.ensurePersistentDisk(
        { ...spec, disk_type: "balanced", zone: requireGcpZone(volume) },
        creds,
      );
    },
    inspect: async (volume, creds) =>
      await gcpProvider.inspectPersistentDisk(
        { name: volume.provider_disk_id, zone: requireGcpZone(volume) },
        creds,
      ),
    resize: async (volume, spec, creds) => {
      await gcpProvider.resizePersistentDisk(
        { ...spec, zone: requireGcpZone(volume) },
        creds,
      );
    },
    delete: async (volume, creds) => {
      await gcpProvider.deletePersistentDisk(
        { name: volume.provider_disk_id, zone: requireGcpZone(volume) },
        creds,
      );
    },
    detachFromStoppedVm: detachGcpHomeVolume,
  },

  listInventory: listGcpInventory,
  deleteOrphanAddress: async (resource) => {
    if (!resource.region) throw new Error("orphan GCP address has no region");
    const config = await getComputeVmConfig();
    const { options, project } = gcpClientOptions(config);
    try {
      const [operation] = await new AddressesClient(options).delete({
        project,
        region: resource.region,
        address: resource.resource_name ?? resource.resource_id,
      });
      await waitForRegionalOperation({
        response: operation,
        config,
        region: resource.region,
      });
    } catch (err) {
      if (!isProviderNotFound(err)) throw err;
    }
  },
  deleteOrphanBootDisk: async (resource, config, name) => {
    if (!resource.zone) throw new Error("orphan GCP boot disk has no zone");
    const { options, project } = gcpClientOptions(config);
    try {
      const [operation] = await new DisksClient(options).delete({
        project,
        zone: resource.zone,
        disk: name,
      });
      await waitForZonalOperation({
        response: operation,
        config,
        zone: resource.zone,
      });
    } catch (err) {
      if (!isProviderNotFound(err)) throw err;
    }
  },
};
