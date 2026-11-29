/*
 * Project-host bootstrap lifecycle (cloud-init only)
 *
 * Overview:
 * - Cloud-init/startup-script runs once at first boot using a short-lived
 *   bootstrap token to fetch a larger script from the hub.
 * - The bootstrap script prepares the host, writes logs, and never re-runs
 *   after a successful bootstrap (guarded by root-owned markers:
 *   /var/lib/cocalc-host-bootstrap/.bootstrap_done, or on older hosts
 *   /var/lib/cocalc/.bootstrap_done). Its state lives in the root-only
 *   /var/lib/cocalc-host-bootstrap.
 *
 * What bootstrap does:
 * - Disables unattended upgrades during bootstrap (prevents apt locks), then
 *   reinstalls/enables them at the end.
 * - Installs required packages (podman, btrfs, uidmap, slirp4netns,
 *   fuse-overlayfs, rsync, crun, cron, chrony, etc.).
 * - For GPU hosts: installs nvidia-container-toolkit and generates CDI config.
 * - Enables time sync via chrony.
 * - Detects public IP when needed (if public_ip is not known at provision).
 * - Ensures subuid/subgid ranges for the ssh user to allow rootless podman.
 * - Prepares /mnt/cocalc:
 *   - Uses an attached data disk when available, otherwise creates a loopback
 *     image at /var/lib/cocalc/cocalc.img.
 *   - Never re-formats an existing btrfs data disk.
 *   - Mounts /mnt/cocalc and creates /mnt/cocalc/data subvolume.
 * - Configures podman storage to live on /mnt/cocalc (via storage.conf).
 * - Writes /etc/cocalc/project-host.env with runtime config.
 * - Creates /etc/cocalc/project-host.local.env for durable local overrides.
 * - Fetches and installs:
 *   - project-host bundle
 *   - project bundle
 *   - tools bundle
 * - Writes helper scripts in ~/cocalc-host/bin (wrappers to runtime scripts).
 * - Installs /usr/local/sbin/cocalc-grow-btrfs and runs it on boot.
 * - Sets cron @reboot hook to start project-host without re-running bootstrap.
 * - Installs and enables cloudflared (if Cloudflare tunnel is enabled).
 *
 * Notes:
 * - there is no SSH bootstrap; cloud-init/startup-script is the only path.
 * - cloudflared runs under systemd and restarts on reboot.
 */

import { hostSshUser } from "./host-ssh-metadata";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { buildHostSpec } from "./host-util";
import { gcpInternalHostname, normalizeProviderId } from "@cocalc/cloud";
import { ONPREM_MASTER_CONAT_TUNNEL_LOCAL_PORT } from "@cocalc/conat/project-host/api";
import type {
  HostMachine,
  HostRuntimeArtifact,
} from "@cocalc/conat/hub/api/hosts";
import type { HostRuntime } from "@cocalc/cloud/types";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { resolveProjectContentDomain } from "./host-content-dns";
import {
  isSafeHostSoftwareChannel,
  isSafeHostSoftwareVersion,
  loadTrustedEffectiveRuntimeDeployments,
  safeHostSoftwareVersionOrUndefined,
} from "@cocalc/server/conat/api/host-software-admin";
import { getLaunchpadLocalConfig } from "@cocalc/server/launchpad/mode";
import getPool from "@cocalc/database/pool";
import siteURL from "@cocalc/database/settings/site-url";
import getLogger from "@cocalc/backend/logger";
import { getServerProvider } from "./providers";
import {
  ensureCloudflareTunnelForHost,
  type CloudflareTunnel,
} from "./cloudflare-tunnel";
import { deriveProjectHostHostname } from "./derived-domains";
import { machineHasGpu } from "./host-gpu";
import {
  DEFAULT_GCP_BAY_ROUTER_PORT,
  isDevGcpReverseTunnelEnabled,
  resolveGcpInternalConatUrl,
  resolveGcpManagedHostInternalUrl,
  resolveProjectHostRouteMode,
  shouldUseGcpInternalConatUrl,
} from "./internal-network";
import { getHostSshPublicKeys } from "./ssh-key";
import { observedRuntimeArtifactsFromMetadata } from "../conat/api/hosts-runtime-observation";

const logger = getLogger("server:cloud:bootstrap-host");
const pool = () => getPool();
export const DEFAULT_PROJECT_HOST_NODE_VERSION = "26";
// The pinned OCI runtime of a separate host: project-runner's OCI_RUNTIME_PATH
// and bootstrap.py's (a test keeps the three equal). Not imported: that module
// acts on the daemon's state when loaded.
export const OCI_RUNTIME_PATH_FOR_BOOTSTRAP = "/usr/local/libexec/cocalc/crun";

type HostBootstrapState = {
  status?: "pending" | "running" | "done";
  started_at?: string;
  finished_at?: string;
  pending_at?: string;
};

type HostMetadata = {
  machine?: HostMachine;
  runtime?: HostRuntime;
  bootstrap?: HostBootstrapState;
  cloudflare_tunnel?: CloudflareTunnel;
  [key: string]: any;
};

type ProjectHostRow = {
  id: string;
  name?: string;
  region?: string;
  public_url?: string;
  internal_url?: string;
  ssh_server?: string;
  status?: string;
  metadata?: HostMetadata;
};

function shouldPublishTunnelBrowserDns(metadata: HostMetadata): boolean {
  const route = metadata.public_route;
  if (route?.active_mode === "cloudflare-proxy") return false;
  return !(
    route?.status === "preparing" && route?.desired_mode === "cloudflare-proxy"
  );
}

const DEFAULT_SOFTWARE_BASE_URL = "https://software.cocalc.ai/software";
type BootstrapManagedArtifact =
  | "project-host"
  | "container-runtime"
  | "project-bundle"
  | "tools"
  | "bootstrap-environment";

function normalizeSoftwareBaseUrl(raw: string): string {
  const trimmed = (raw || "").trim();
  const base = trimmed || DEFAULT_SOFTWARE_BASE_URL;
  return base.replace(/\/+$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  const host = `${hostname || ""}`.trim().toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host.startsWith("127.")
  );
}

let currentGcpInternalHostnamePromise: Promise<string | undefined> | undefined;

export function normalizeGcpProjectId(value?: string): string | undefined {
  const projectId = `${value ?? ""}`.trim().toLowerCase();
  return projectId || undefined;
}

export function configuredGcpProjectIdFromServiceAccountJson(
  serviceAccountJson?: string,
): string | undefined {
  const raw = `${serviceAccountJson ?? ""}`.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return normalizeGcpProjectId(parsed?.project_id);
  } catch {
    return undefined;
  }
}

async function getCurrentGcpInternalHostname({}: Record<
  string,
  never
> = {}): Promise<string | undefined> {
  currentGcpInternalHostnamePromise ??= (async () => {
    try {
      const response = await fetch(
        "http://metadata.google.internal/computeMetadata/v1/instance/hostname",
        {
          headers: { "Metadata-Flavor": "Google" },
          signal: AbortSignal.timeout(1500),
        },
      );
      if (!response.ok) return undefined;
      return gcpInternalHostname({
        configuredHostname: `${await response.text()}`.trim(),
      });
    } catch {
      return undefined;
    }
  })();
  const hostname = await currentGcpInternalHostnamePromise;
  if (!hostname) {
    currentGcpInternalHostnamePromise = undefined;
  }
  return hostname;
}

async function resolveMasterConatServer({
  providerId,
  configuredAddress,
}: {
  providerId?: string;
  configuredAddress?: string;
}): Promise<string | undefined> {
  const address = `${configuredAddress ?? ""}`.trim();
  if (!address) return undefined;
  if (providerId !== "gcp") return address;
  const internalMode =
    `${process.env.COCALC_GCP_INTERNAL_MASTER_CONAT_MODE ?? ""}`
      .trim()
      .toLowerCase();
  if (
    ["0", "false", "off", "never", "disable", "disabled"].includes(internalMode)
  ) {
    return address;
  }
  const internalHostname = await getCurrentGcpInternalHostname();
  if (!internalHostname) return address;
  if (
    !shouldUseGcpInternalConatUrl({
      currentAddress: address,
      bayInternalHostname: internalHostname,
      mode: internalMode,
    })
  ) {
    return address;
  }
  const routerPort =
    Number.parseInt(
      `${process.env.COCALC_BAY_ROUTER_PORT ?? process.env.COCALC_GCP_INTERNAL_MASTER_CONAT_PORT ?? ""}`,
      10,
    ) || DEFAULT_GCP_BAY_ROUTER_PORT;
  return (
    resolveGcpInternalConatUrl({
      currentAddress: address,
      bayInternalHostname: internalHostname,
      routerPort,
    }) ?? address
  );
}

function softwareBaseUrlFromLaunchpadBaseUrl(
  launchpadBaseUrl?: string,
): string | undefined {
  const raw = `${launchpadBaseUrl ?? ""}`.trim();
  if (!raw) return;
  try {
    const parsed = new URL(raw);
    if (isLoopbackHostname(parsed.hostname)) {
      return;
    }
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/software`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return;
  }
}

export async function resolveSoftwareBaseUrl({
  configured,
  useOnPremSettings,
  host_id,
  launchpadBaseUrl,
}: {
  configured: string;
  useOnPremSettings: boolean;
  host_id: string;
  launchpadBaseUrl?: string;
}): Promise<string> {
  const normalized = normalizeSoftwareBaseUrl(configured);
  if (useOnPremSettings) {
    return normalized;
  }
  try {
    const parsed = new URL(normalized);
    if (!isLoopbackHostname(parsed.hostname)) {
      return normalized;
    }
  } catch {
    return normalized;
  }
  let replacement =
    softwareBaseUrlFromLaunchpadBaseUrl(launchpadBaseUrl) ??
    DEFAULT_SOFTWARE_BASE_URL;
  let source: "launchpad-base-url" | "site-url" | "default" =
    replacement === DEFAULT_SOFTWARE_BASE_URL
      ? "default"
      : "launchpad-base-url";
  if (source !== "launchpad-base-url") {
    try {
      const publicSite = (await siteURL()).replace(/\/+$/, "");
      const candidate = `${publicSite}/software`;
      const parsedCandidate = new URL(candidate);
      if (!isLoopbackHostname(parsedCandidate.hostname)) {
        replacement = candidate.replace(/\/+$/, "");
        source = "site-url";
      }
    } catch {
      // keep default replacement
    }
  }
  logger.warn("bootstrap host: replaced loopback software base url", {
    host_id,
    requested: normalized,
    effective: replacement,
    source,
  });
  return replacement;
}

type SoftwareArch = "amd64" | "arm64";
type SoftwareOs = "linux" | "darwin";

function normalizeArch(raw?: string): SoftwareArch | undefined {
  if (!raw) return undefined;
  const value = raw.toLowerCase();
  if (value === "amd64" || value === "x86_64" || value === "x64")
    return "amd64";
  if (value === "arm64" || value === "aarch64") return "arm64";
  return undefined;
}

function normalizeOs(raw?: string): SoftwareOs | undefined {
  if (!raw) return undefined;
  const value = raw.toLowerCase();
  if (value === "linux") return "linux";
  if (value === "darwin" || value === "macos" || value === "osx")
    return "darwin";
  return undefined;
}

async function resolveSelfHostArch(connectorId: string): Promise<{
  arch?: SoftwareArch;
  os?: SoftwareOs;
}> {
  const { rows } = await pool().query<{
    metadata: Record<string, any>;
  }>(
    `SELECT metadata
       FROM self_host_connectors
      WHERE connector_id=$1 AND revoked IS NOT TRUE`,
    [connectorId],
  );
  const metadata = rows[0]?.metadata ?? {};
  return {
    arch: normalizeArch(metadata.arch),
    os: normalizeOs(metadata.os),
  };
}

async function resolveTargetPlatform({
  providerId,
  row,
  runtime,
  machine,
}: {
  providerId?: string;
  row: ProjectHostRow;
  runtime?: HostRuntime;
  machine: HostMachine;
}): Promise<{ os: SoftwareOs; arch: SoftwareArch; source: string }> {
  const fromMetadata = normalizeArch(
    runtime?.metadata?.arch ??
      runtime?.metadata?.architecture ??
      machine.metadata?.arch ??
      machine.metadata?.architecture,
  );
  if (fromMetadata) {
    return { os: "linux", arch: fromMetadata, source: "metadata" };
  }
  if (providerId === "self-host" && row.region) {
    const connectorInfo = await resolveSelfHostArch(row.region);
    if (connectorInfo.arch) {
      return {
        os: "linux",
        arch: connectorInfo.arch,
        source: "self-host-connector",
      };
    }
  }
  return { os: "linux", arch: "amd64", source: "default" };
}

function resolveBootstrapSelector({
  metadata,
  settings,
  promotedVersion,
}: {
  metadata: HostMetadata;
  settings: {
    project_hosts_bootstrap_channel?: string;
    project_hosts_bootstrap_version?: string;
  };
  promotedVersion?: string;
}): { selector: string; source: string } {
  const metaChannel =
    typeof metadata.bootstrap_channel === "string"
      ? metadata.bootstrap_channel.trim()
      : "";
  const metaVersion =
    typeof metadata.bootstrap_version === "string"
      ? metadata.bootstrap_version.trim()
      : "";
  const settingsChannel =
    settings.project_hosts_bootstrap_channel?.trim() || "";
  const settingsVersion =
    settings.project_hosts_bootstrap_version?.trim() || "";
  const deploymentVersion = `${promotedVersion ?? ""}`.trim();
  // The selector goes into the host's bootstrap URLs, and the host's own
  // metadata is host-reported: the first candidate that is a safe version or
  // a known channel wins.
  const candidates: Array<[string, string]> = [
    [metaVersion, "host-version"],
    [metaChannel, "host-channel"],
    [deploymentVersion, "deployment-version"],
    [settingsVersion, "site-version"],
    [settingsChannel, "site-channel"],
  ];
  for (const [selector, source] of candidates) {
    if (
      selector &&
      (isSafeHostSoftwareVersion(selector) ||
        isSafeHostSoftwareChannel(selector))
    ) {
      return { selector, source };
    }
  }
  return { selector: "latest", source: "default" };
}

async function fetchText(url: string, redirects = 3): Promise<string> {
  const target = new URL(url);
  const client = target.protocol === "http:" ? http : https;
  return await new Promise((resolve, reject) => {
    const req = client.request(
      {
        method: "GET",
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", async () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (status >= 300 && status < 400 && res.headers.location) {
            if (redirects <= 0) {
              reject(new Error(`text fetch redirect limit exceeded: ${url}`));
              return;
            }
            try {
              resolve(await fetchText(res.headers.location, redirects - 1));
            } catch (err) {
              reject(err);
            }
            return;
          }
          if (status < 200 || status >= 300) {
            reject(
              new Error(`text fetch failed (${status}): ${body.slice(0, 200)}`),
            );
            return;
          }
          resolve(body);
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function fetchSha256(url: string): Promise<string | undefined> {
  try {
    const text = await fetchText(url);
    const token = text.trim().split(/\s+/)[0];
    return token || undefined;
  } catch {
    return undefined;
  }
}

function extractArtifactVersion(
  url: string,
  artifact: "project-host" | "container-runtime" | "project" | "tools",
): string | undefined {
  if (!url) return undefined;
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(new RegExp(`/${artifact}/([^/]+)/`));
    return match?.[1];
  } catch {
    return undefined;
  }
}

function buildExamHostname({
  hostHostname,
}: {
  hostHostname?: string;
}): string | undefined {
  const raw = `${hostHostname ?? ""}`.trim().toLowerCase();
  if (!raw) return undefined;
  const labels = raw.split(".");
  const first = labels[0] ?? "";
  if (!first.startsWith("host-")) return undefined;
  labels[0] = `exam-${first.slice("host-".length)}`;
  return labels.join(".");
}

export type BootstrapScripts = {
  expectedOs: string;
  expectedArch: string;
  bootstrapSelector: string;
  bootstrapPyUrl: string;
  bootstrapPyShaUrl: string;
  publicUrl: string;
  internalUrl: string;
  sshServer: string;
  bootstrapUser: string;
  runtimeUser: string;
  hasGpu: boolean;
  imageSizeGb: string;
  rootReserveGb: string;
  dataDiskDevices: string;
  dataDiskCandidates: string;
  sharedScratchEnabled: boolean;
  sharedScratchDiskDevices: string;
  sharedScratchHostMount: string;
  sharedScratchProjectMount: string;
  projectIoCapacity: {
    version: 1;
    provider: string;
    targets: Array<{
      mountpoint: string;
      discovery: "btrfs" | "mount";
      disk_type: string;
      required: boolean;
    }>;
  };
  projectIoPolicy: ProjectIoPolicy;
  envFile: string;
  envLines: string[];
  nodeVersion: string;
  projectHostBundleUrl: string;
  projectHostBundleSha256: string;
  projectHostBundleRemote: string;
  projectHostBundleDir: string;
  projectHostBundlesRoot: string;
  projectHostCurrent: string;
  projectHostBin: string;
  projectHostVersion: string;
  projectHostFallbackManifestUrl: string;
  containerRuntimeUrl: string;
  containerRuntimeSha256: string;
  containerRuntimeRoot: string;
  containerRuntimeDir: string;
  containerRuntimeRemote: string;
  containerRuntimeVersion: string;
  containerRuntimeFallbackManifestUrl: string;
  projectBundleUrl: string;
  projectBundleSha256: string;
  projectBundlesRoot: string;
  projectBundleDir: string;
  projectBundleRemote: string;
  projectBundleVersion: string;
  projectBundleFallbackManifestUrl: string;
  toolsManifestUrl: string;
  toolsUrl: string;
  toolsSha256: string;
  toolsRoot: string;
  toolsDir: string;
  toolsRemote: string;
  toolsVersion: string;
  toolsFallbackManifestUrl: string;
  tunnel?: CloudflareTunnel;
  cloudflaredConfig?: {
    enabled: boolean;
    hostname?: string;
    examHostname?: string;
    port?: number;
    sshHostname?: string;
    sshPort?: number;
    token?: string;
    tunnelId?: string;
    credsJson?: string;
    protocol?: "auto" | "quic" | "http2";
    gracePeriodSeconds?: number;
  };
};

type ProjectIoLimits = {
  rbps: number;
  wbps: number;
  riops: number;
  wiops: number;
};

export type ProjectIoPolicy = {
  version: 1;
  mode: "disabled" | "enforce";
  mountpoint: "/mnt/cocalc";
  profile: string;
  capacitySource: string;
  capacity: { mode: "static" | "gcp-pd-balanced" };
  pool: ProjectIoLimits;
  leafClasses: Record<
    "standard" | "member" | "premium",
    ProjectIoLimits & { weight: number }
  >;
  adaptive: {
    enabled: false;
    sampleMs: 5000;
    enterSamples: 6;
    recoverSamples: 24;
  };
  ioCost: { mode: "disabled" };
};

export function buildProjectIoCapacity({
  providerId,
  diskType,
  sharedScratchEnabled,
  sharedScratchDiskType,
}: {
  providerId?: string;
  diskType?: string;
  sharedScratchEnabled: boolean;
  sharedScratchDiskType?: string;
}): BootstrapScripts["projectIoCapacity"] {
  return {
    version: 1,
    provider: providerId ?? "unknown",
    targets: [
      {
        mountpoint: "/mnt/cocalc",
        discovery: "btrfs",
        disk_type: diskType ?? "unknown",
        required: true,
      },
      ...(sharedScratchEnabled
        ? [
            {
              mountpoint: "/mnt/cocalc-scratch",
              discovery: "mount" as const,
              disk_type: sharedScratchDiskType ?? diskType ?? "unknown",
              required: true,
            },
          ]
        : []),
    ],
  };
}

export function buildProjectIoPolicy({
  providerId,
  diskType,
  sharedScratchEnabled,
  sharedScratchDiskType,
}: {
  providerId?: string;
  diskType?: string;
  sharedScratchEnabled: boolean;
  sharedScratchDiskType?: string;
}): ProjectIoPolicy {
  const supportsDynamicCapacity =
    providerId === "gcp" &&
    diskType === "balanced" &&
    (!sharedScratchEnabled || sharedScratchDiskType === "balanced");
  const mode = supportsDynamicCapacity ? "enforce" : "disabled";
  const capacityMode = supportsDynamicCapacity ? "gcp-pd-balanced" : "static";
  const limits = supportsDynamicCapacity
    ? {
        rbps: 64 * 1024 * 1024,
        wbps: 32 * 1024 * 1024,
        riops: 2000,
        wiops: 1000,
      }
    : { rbps: 0, wbps: 0, riops: 0, wiops: 0 };
  return {
    version: 1,
    mode,
    mountpoint: "/mnt/cocalc",
    profile: supportsDynamicCapacity
      ? "gcp-pd-balanced-btrfs-headroom"
      : "unconfigured",
    capacitySource: supportsDynamicCapacity
      ? "gcp-pd-balanced-btrfs-headroom-2026-08-04"
      : "unconfigured",
    capacity: { mode: capacityMode },
    pool: limits,
    leafClasses: {
      standard: {
        weight: 100,
        rbps: limits.rbps / 4,
        wbps: limits.wbps / 4,
        riops: limits.riops / 4,
        wiops: limits.wiops / 4,
      },
      member: {
        weight: 200,
        rbps: limits.rbps / 2,
        wbps: limits.wbps / 2,
        riops: limits.riops / 2,
        wiops: limits.wiops / 2,
      },
      premium: {
        weight: 400,
        rbps: (limits.rbps * 3) / 4,
        wbps: (limits.wbps * 3) / 4,
        riops: (limits.riops * 3) / 4,
        wiops: (limits.wiops * 3) / 4,
      },
    },
    adaptive: {
      enabled: false,
      sampleMs: 5000,
      enterSamples: 6,
      recoverSamples: 24,
    },
    ioCost: { mode: "disabled" },
  };
}

async function loadBootstrapArtifactDesiredVersions(
  host_id: string,
): Promise<Partial<Record<BootstrapManagedArtifact, string>>> {
  const deployments = await loadTrustedEffectiveRuntimeDeployments({
    host_id,
  });
  const versions: Partial<Record<BootstrapManagedArtifact, string>> = {};
  for (const deployment of deployments ?? []) {
    if (deployment.target_type !== "artifact") continue;
    const target = deployment.target as HostRuntimeArtifact;
    if (
      target !== "project-host" &&
      target !== "container-runtime" &&
      target !== "project-bundle" &&
      target !== "tools" &&
      target !== "bootstrap-environment"
    ) {
      continue;
    }
    const desired = `${deployment.desired_version ?? ""}`.trim();
    if (!desired) continue;
    versions[target] = desired;
  }
  return versions;
}

function compareNumericVersionLike(
  left?: string,
  right?: string,
): number | undefined {
  const a = `${left ?? ""}`.trim();
  const b = `${right ?? ""}`.trim();
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return undefined;
  const leftValue = BigInt(a);
  const rightValue = BigInt(b);
  if (leftValue === rightValue) return 0;
  return leftValue > rightValue ? 1 : -1;
}

function isBuildIdLike(value?: string): boolean {
  return /^\d{8}T\d{6}Z-[a-z0-9]+(?:-dirty)?-[a-z0-9]+$/i.test(
    `${value ?? ""}`.trim(),
  );
}

function observedBootstrapArtifactVersions(
  row: ProjectHostRow,
): Partial<
  Record<Exclude<BootstrapManagedArtifact, "bootstrap-environment">, string>
> {
  const versions: Partial<
    Record<Exclude<BootstrapManagedArtifact, "bootstrap-environment">, string>
  > = {};
  for (const artifact of observedRuntimeArtifactsFromMetadata(row as any)) {
    const currentVersion = `${artifact.current_version ?? ""}`.trim();
    if (!currentVersion) continue;
    if (
      artifact.artifact === "project-host" ||
      artifact.artifact === "container-runtime" ||
      artifact.artifact === "project-bundle" ||
      artifact.artifact === "tools"
    ) {
      versions[artifact.artifact] = currentVersion;
    }
  }
  return versions;
}

function installedBootstrapArtifactVersions(
  row: ProjectHostRow,
): Partial<
  Record<Exclude<BootstrapManagedArtifact, "bootstrap-environment">, string[]>
> {
  const versions: Partial<
    Record<Exclude<BootstrapManagedArtifact, "bootstrap-environment">, string[]>
  > = {};
  for (const artifact of observedRuntimeArtifactsFromMetadata(row as any)) {
    if (
      artifact.artifact !== "project-host" &&
      artifact.artifact !== "container-runtime" &&
      artifact.artifact !== "project-bundle" &&
      artifact.artifact !== "tools"
    ) {
      continue;
    }
    const installed = new Set(artifact.installed_versions ?? []);
    const current = `${artifact.current_version ?? ""}`.trim();
    if (current) installed.add(current);
    versions[artifact.artifact] = [...installed].filter(Boolean);
  }
  return versions;
}

function chooseBootstrapArtifactVersion({
  host_id,
  artifact,
  desiredVersion,
  observedVersion,
}: {
  host_id: string;
  artifact: Exclude<BootstrapManagedArtifact, "bootstrap-environment">;
  desiredVersion?: string;
  observedVersion?: string;
}): string | undefined {
  // A version goes into the host's download URLs and install paths; the
  // observed one is host-reported. An unsafe one is ignored.
  const desired = safeHostSoftwareVersionOrUndefined(
    `${desiredVersion ?? ""}`.trim(),
    host_id,
    `bootstrap ${artifact} desired`,
  );
  const observed = safeHostSoftwareVersionOrUndefined(
    `${observedVersion ?? ""}`.trim(),
    host_id,
    `bootstrap ${artifact} observed`,
  );
  if (!desired) return observed;
  if (!observed) return desired;
  if (isBuildIdLike(desired) && /^\d+$/.test(observed)) {
    logger.warn(
      "bootstrap host: desired artifact version is a build id; preferring observed numeric artifact version",
      {
        host_id,
        artifact,
        desired,
        observed,
      },
    );
    return observed;
  }
  const comparison = compareNumericVersionLike(desired, observed);
  if (comparison != null && comparison < 0) {
    logger.warn(
      "bootstrap host: observed installed artifact is newer than desired runtime deployment; preferring observed version",
      {
        host_id,
        artifact,
        desired,
        observed,
      },
    );
    return observed;
  }
  return desired;
}

function versionedSoftwareArtifactUrl({
  baseUrl,
  artifact,
  version,
  os,
  arch,
}: {
  baseUrl: string;
  artifact: Exclude<BootstrapManagedArtifact, "bootstrap-environment">;
  version: string;
  os: SoftwareOs;
  arch: SoftwareArch;
}): string {
  if (artifact === "project-host") {
    return `${baseUrl}/project-host/${version}/bundle-${os}.tar.xz`;
  }
  if (artifact === "project-bundle") {
    return `${baseUrl}/project/${version}/bundle-${os}.tar.xz`;
  }
  if (artifact === "container-runtime") {
    return `${baseUrl}/container-runtime/${version}/container-runtime-${os}-${arch}.tar.xz`;
  }
  return `${baseUrl}/tools/${version}/tools-${os}-${arch}.tar.xz`;
}

async function resolveBootstrapArtifactBundle({
  softwareBaseUrl,
  artifact,
  desiredVersion,
  installedVersions,
  targetOs,
  targetArch,
}: {
  softwareBaseUrl: string;
  artifact: Exclude<BootstrapManagedArtifact, "bootstrap-environment">;
  desiredVersion?: string;
  // Version directories the host last reported as installed.
  installedVersions?: string[];
  targetOs: SoftwareOs;
  targetArch: SoftwareArch;
}): Promise<{
  manifestUrl: string;
  url: string;
  sha256?: string;
  version: string;
  // Set when a kept installed version can't be downloaded: the host uses
  // this manifest if the version directory turns out to be missing.
  fallbackManifestUrl?: string;
}> {
  const manifestUrl =
    artifact === "tools" || artifact === "container-runtime"
      ? `${softwareBaseUrl}/${artifact}/latest-${targetOs}-${targetArch}.json`
      : `${softwareBaseUrl}/${artifact === "project-bundle" ? "project" : "project-host"}/latest-${targetOs}.json`;
  const version = `${desiredVersion ?? ""}`.trim();
  if (version) {
    const url = versionedSoftwareArtifactUrl({
      baseUrl: softwareBaseUrl,
      artifact,
      version,
      os: targetOs,
      arch: targetArch,
    });
    const sha256 = await fetchSha256(`${url}.sha256`);
    if (sha256) {
      return {
        manifestUrl: "",
        url,
        sha256,
        version,
      };
    }
    if (installedVersions?.includes(version)) {
      // The host already has the desired version (e.g. a build that was
      // installed directly or since pruned from the store). Bootstrap reuses
      // an existing version directory without downloading, so keep it rather
      // than silently moving the host to whatever "latest" is on reboot.
      logger.warn(
        "bootstrap host: desired artifact bundle is unavailable but already installed; keeping it",
        {
          artifact,
          desired_version: version,
          software_base_url: softwareBaseUrl,
        },
      );
      return {
        manifestUrl: "",
        url,
        version,
        fallbackManifestUrl: manifestUrl,
      };
    }
    logger.warn(
      "bootstrap host: desired artifact bundle is unavailable; falling back to latest manifest",
      {
        artifact,
        desired_version: version,
        software_base_url: softwareBaseUrl,
        os: targetOs,
        arch: targetArch,
      },
    );
  }
  const resolved = await resolveSoftwareArtifact(manifestUrl, {
    os: targetOs,
    ...(artifact === "tools" || artifact === "container-runtime"
      ? { arch: targetArch }
      : {}),
  });
  const resolvedVersion =
    extractArtifactVersion(
      resolved.url,
      artifact === "project-bundle" ? "project" : artifact,
    ) || "latest";
  return {
    manifestUrl,
    url: resolved.url,
    sha256: resolved.sha256,
    version: resolvedVersion,
  };
}

export function resolveBootstrapImageSizeGb({
  providerId,
  isSelfHost,
  diskGb,
}: {
  providerId?: string;
  isSelfHost: boolean;
  diskGb?: number;
}): string {
  if (isSelfHost || providerId === "lambda") {
    return "auto";
  }
  const parsed = Number(diskGb ?? 100);
  return String(Math.max(20, Number.isFinite(parsed) ? parsed : 100));
}

export function resolveBootstrapRootReserveGb(raw?: unknown): string {
  const parsed = Number(
    raw ?? process.env.COCALC_PROJECT_HOST_BOOTSTRAP_ROOT_RESERVE_GB ?? "",
  );
  if (Number.isFinite(parsed) && parsed > 0) {
    return String(Math.max(1, Math.floor(parsed)));
  }
  return "25";
}

export function resolveBootstrapStorageAdmissionMode(
  metadata?: HostMetadata,
): "enforce" | "observe" {
  const configured = `${
    metadata?.storage_admission_mode ??
    metadata?.machine?.metadata?.storage_admission_mode ??
    ""
  }`
    .trim()
    .toLowerCase();
  if (configured === "enforce" || configured === "observe") {
    return configured;
  }
  return `${metadata?.billing?.funding_mode ?? ""}`.trim().toLowerCase() ===
    "site-funded"
    ? "enforce"
    : "observe";
}

export function projectHostRuntimeUser(): string {
  return (
    `${process.env.COCALC_PROJECT_HOST_RUNTIME_USER || "cocalc-host"}`.trim() ||
    "cocalc-host"
  );
}

export async function buildBootstrapScripts(
  row: ProjectHostRow,
  opts: {
    tunnel?: CloudflareTunnel;
    publicIpOverride?: string;
    launchpadBaseUrl?: string;
  } = {},
): Promise<BootstrapScripts> {
  const runtime = row.metadata?.runtime;
  const metadata = row.metadata ?? {};
  const machine: HostMachine = metadata.machine ?? {};
  const providerId = normalizeProviderId(machine.cloud);
  const isSelfHost = providerId === "self-host";
  const hasGpu = machineHasGpu(machine);
  const selfHostKind = machine.metadata?.self_host_kind;
  const isSelfHostDirect = isSelfHost && selfHostKind === "direct";
  const bootstrapUser = isSelfHostDirect
    ? "\${BOOTSTRAP_USER}"
    : hostSshUser(runtime?.ssh_user ?? machine.metadata?.ssh_user);
  const runtimeUser = projectHostRuntimeUser();
  const rawSelfHostMode = machine.metadata?.self_host_mode;
  const effectiveSelfHostMode =
    isSelfHost && (!rawSelfHostMode || rawSelfHostMode === "local")
      ? "local"
      : rawSelfHostMode;
  const useOnPremSettings = isSelfHost && effectiveSelfHostMode === "local";
  const publicIp = opts.publicIpOverride ?? runtime?.public_ip ?? "";
  if (!publicIp && !useOnPremSettings) {
    throw new Error("bootstrap requires public_ip");
  }

  const serverSettings = await getServerSettings();
  const {
    project_hosts_software_base_url,
    project_hosts_bootstrap_channel,
    project_hosts_bootstrap_version,
    project_hosts_route_mode,
    google_cloud_service_account_json,
  } = serverSettings;
  const forcedSoftwareBaseUrl =
    process.env.COCALC_PROJECT_HOST_SOFTWARE_BASE_URL_FORCE?.trim() || "";
  const softwareBaseConfigured =
    forcedSoftwareBaseUrl ||
    project_hosts_software_base_url ||
    process.env.COCALC_PROJECT_HOST_SOFTWARE_BASE_URL ||
    "";
  const softwareBaseUrl = await resolveSoftwareBaseUrl({
    configured: softwareBaseConfigured,
    useOnPremSettings,
    host_id: row.id,
    launchpadBaseUrl: opts.launchpadBaseUrl,
  });
  if (!softwareBaseUrl) {
    throw new Error("project host software base URL is not configured");
  }
  const targetPlatform = await resolveTargetPlatform({
    providerId,
    row,
    runtime,
    machine,
  });
  const desiredArtifactVersions = await loadBootstrapArtifactDesiredVersions(
    row.id,
  );
  const observedArtifactVersions = observedBootstrapArtifactVersions(row);
  const installedArtifactVersions = installedBootstrapArtifactVersions(row);
  const gcpProjectId =
    normalizeGcpProjectId(
      runtime?.metadata?.gcp_project_id ?? runtime?.metadata?.project_id,
    ) ??
    configuredGcpProjectIdFromServiceAccountJson(
      google_cloud_service_account_json,
    );
  const resolvedHostBundle = await resolveBootstrapArtifactBundle({
    softwareBaseUrl,
    artifact: "project-host",
    desiredVersion: chooseBootstrapArtifactVersion({
      host_id: row.id,
      artifact: "project-host",
      desiredVersion: desiredArtifactVersions["project-host"],
      observedVersion: observedArtifactVersions["project-host"],
    }),
    installedVersions: installedArtifactVersions["project-host"],
    targetOs: targetPlatform.os,
    targetArch: targetPlatform.arch,
  });
  const projectHostBundleUrl = resolvedHostBundle.url;
  const projectHostBundleSha256 = (resolvedHostBundle.sha256 ?? "").replace(
    /[^a-f0-9]/gi,
    "",
  );
  const resolvedContainerRuntime = await resolveBootstrapArtifactBundle({
    softwareBaseUrl,
    artifact: "container-runtime",
    desiredVersion: chooseBootstrapArtifactVersion({
      host_id: row.id,
      artifact: "container-runtime",
      desiredVersion: desiredArtifactVersions["container-runtime"],
      observedVersion: observedArtifactVersions["container-runtime"],
    }),
    installedVersions: installedArtifactVersions["container-runtime"],
    targetOs: targetPlatform.os,
    targetArch: targetPlatform.arch,
  });
  const containerRuntimeUrl = resolvedContainerRuntime.url;
  const containerRuntimeSha256 = (
    resolvedContainerRuntime.sha256 ?? ""
  ).replace(/[^a-f0-9]/gi, "");
  const resolvedProjectBundle = await resolveBootstrapArtifactBundle({
    softwareBaseUrl,
    artifact: "project-bundle",
    desiredVersion: chooseBootstrapArtifactVersion({
      host_id: row.id,
      artifact: "project-bundle",
      desiredVersion: desiredArtifactVersions["project-bundle"],
      observedVersion: observedArtifactVersions["project-bundle"],
    }),
    installedVersions: installedArtifactVersions["project-bundle"],
    targetOs: targetPlatform.os,
    targetArch: targetPlatform.arch,
  });
  const projectBundleUrl = resolvedProjectBundle.url;
  const projectBundleSha256 = (resolvedProjectBundle.sha256 ?? "").replace(
    /[^a-f0-9]/gi,
    "",
  );
  const resolvedTools = await resolveBootstrapArtifactBundle({
    softwareBaseUrl,
    artifact: "tools",
    desiredVersion: chooseBootstrapArtifactVersion({
      host_id: row.id,
      artifact: "tools",
      desiredVersion: desiredArtifactVersions.tools,
      observedVersion: observedArtifactVersions.tools,
    }),
    // Not for tools: bootstrap installs root-run binaries (rustic, bees) from
    // the tools archive and requires its checksum, which an unserved version
    // doesn't have. Tools keep the latest-manifest fallback.
    targetOs: targetPlatform.os,
    targetArch: targetPlatform.arch,
  });
  const toolsManifestUrl = resolvedTools.manifestUrl;
  const toolsUrl = resolvedTools.url;
  const toolsSha256 = (resolvedTools.sha256 ?? "").replace(/[^a-f0-9]/gi, "");
  const { selector: bootstrapSelector } = resolveBootstrapSelector({
    metadata,
    settings: {
      project_hosts_bootstrap_channel,
      project_hosts_bootstrap_version,
    },
    promotedVersion: desiredArtifactVersions["bootstrap-environment"],
  });
  const bootstrapPyUrl = `${softwareBaseUrl}/bootstrap/${bootstrapSelector}/bootstrap.py`;
  const bootstrapPyShaUrl = `${bootstrapPyUrl}.sha256`;
  const projectBundleVersion = resolvedProjectBundle.version || "latest";
  const bootstrapHome = isSelfHostDirect
    ? "${BOOTSTRAP_HOME}"
    : bootstrapUser === "root"
      ? "/root"
      : `/home/${bootstrapUser}`;
  const bootstrapRoot = `${bootstrapHome}/cocalc-host`;
  const projectBundlesRoot = "/opt/cocalc/project-bundles";
  const projectBundleDir = `${projectBundlesRoot}/${projectBundleVersion}`;
  const projectBundleRemote = `${bootstrapRoot}/tmp/project-bundle.tar.xz`;
  const projectHostVersion = resolvedHostBundle.version || "latest";
  const projectHostBundleRemote = `${bootstrapRoot}/tmp/project-host-bundle.tar.xz`;
  const containerRuntimeVersion = resolvedContainerRuntime.version || "latest";
  const containerRuntimeRoot = "/opt/cocalc/container-runtime";
  const containerRuntimeDir = `${containerRuntimeRoot}/${containerRuntimeVersion}`;
  const containerRuntimeRemote = `${bootstrapRoot}/tmp/container-runtime.tar.xz`;
  const toolsVersion = resolvedTools.version || "latest";
  const toolsRoot = "/opt/cocalc/tools";
  const toolsDir = `${toolsRoot}/${toolsVersion}`;
  const toolsRemote = `${bootstrapRoot}/tmp/tools.tar.xz`;
  const nodeVersion =
    process.env.COCALC_PROJECT_HOST_NODE_VERSION ||
    DEFAULT_PROJECT_HOST_NODE_VERSION;
  if (!projectHostBundleUrl) {
    throw new Error("project host bundle URL could not be resolved");
  }
  if (!projectBundleUrl) {
    throw new Error("project bundle URL could not be resolved");
  }
  if (!containerRuntimeUrl) {
    throw new Error("container runtime URL could not be resolved");
  }
  if (!toolsUrl) {
    throw new Error("project tools URL could not be resolved");
  }

  const localConfig = useOnPremSettings
    ? getLaunchpadLocalConfig("local")
    : undefined;
  const localConat = localConfig?.http_port
    ? `http://127.0.0.1:${localConfig.http_port}`
    : "";
  const launchpadConat = useOnPremSettings
    ? localConat
    : (opts.launchpadBaseUrl ?? "");
  const masterAddress = await resolveMasterConatServer({
    providerId,
    configuredAddress:
      process.env.MASTER_CONAT_SERVER ??
      process.env.COCALC_MASTER_CONAT_SERVER ??
      launchpadConat,
  });
  if (!masterAddress) {
    throw new Error("MASTER_CONAT_SERVER is not configured");
  }

  const tunnel = useOnPremSettings
    ? undefined
    : (opts.tunnel ??
      (await ensureCloudflareTunnelForHost({
        host_id: row.id,
        existing: metadata.cloudflare_tunnel,
        publish_browser_dns: shouldPublishTunnelBrowserDns(metadata),
      })));
  const tunnelEnabled = !!tunnel;
  const directHttpsEnabled = providerId === "gcp" && !useOnPremSettings;
  const directHttpsHostname =
    deriveProjectHostHostname(row.id, serverSettings) ??
    tunnel?.hostname ??
    publicIp;

  const spec = await buildHostSpec(row);
  const storageMode = machine.storage_mode ?? machine.metadata?.storage_mode;
  const provider = providerId ? getServerProvider(providerId) : undefined;
  const dataDiskDevices =
    provider?.getBootstrapDataDiskDevices?.(spec, storageMode) ?? "";
  const sharedScratchEnabled = Number(spec.shared_disk_gb ?? 0) > 0;
  const sharedScratchDiskDevices = sharedScratchEnabled
    ? (provider?.getBootstrapSharedScratchDiskDevices?.(spec) ?? "")
    : "";
  const sharedScratchHostMount = "/mnt/cocalc-scratch";
  const sharedScratchProjectMount = "/scratch";
  const projectIoCapacity = buildProjectIoCapacity({
    providerId,
    diskType: spec.disk_type,
    sharedScratchEnabled,
    sharedScratchDiskType: spec.shared_disk_type,
  });
  const projectIoPolicy = buildProjectIoPolicy({
    providerId,
    diskType: spec.disk_type,
    sharedScratchEnabled,
    sharedScratchDiskType: spec.shared_disk_type,
  });
  const imageSizeGb = resolveBootstrapImageSizeGb({
    providerId,
    isSelfHost,
    diskGb: spec.disk_gb,
  });
  const rootReserveGb = resolveBootstrapRootReserveGb(
    metadata.bootstrap_root_reserve_gb ??
      machine.metadata?.bootstrap_root_reserve_gb ??
      machine.metadata?.root_reserve_gb,
  );
  const onPremPortRaw = process.env.COCALC_PROJECT_HOST_PORT ?? "";
  const onPremPort = Number.isFinite(Number.parseInt(onPremPortRaw, 10))
    ? Number.parseInt(onPremPortRaw, 10)
    : 9002;
  const onPremBindHost = process.env.COCALC_PROJECT_HOST_BIND ?? "0.0.0.0";
  const onPremUrlHost =
    onPremBindHost === "0.0.0.0" ? "127.0.0.1" : onPremBindHost;
  const port = useOnPremSettings ? onPremPort : tunnelEnabled ? 9002 : 443;
  const sshPort = 2222;
  const publicUrl = useOnPremSettings
    ? `http://${onPremUrlHost}:${port}`
    : tunnel?.hostname
      ? `https://${tunnel.hostname}`
      : row.public_url
        ? row.public_url.replace(/^http:\/\//, "https://")
        : `https://${publicIp || onPremUrlHost}`;
  const projectHostRouteMode = resolveProjectHostRouteMode(
    project_hosts_route_mode,
  );
  const internalUrl = useOnPremSettings
    ? `http://${onPremUrlHost}:${port}`
    : projectHostRouteMode === "public"
      ? publicUrl
      : providerId === "gcp"
        ? (resolveGcpManagedHostInternalUrl({
            runtime: metadata.runtime,
            tunnelEnabled,
            fallbackProjectId: gcpProjectId,
            routeMode: projectHostRouteMode,
          }) ??
          row.internal_url ??
          (tunnel?.hostname
            ? `https://${tunnel.hostname}`
            : `https://${publicIp || onPremUrlHost}`))
        : tunnel?.hostname
          ? `https://${tunnel.hostname}`
          : row.internal_url
            ? row.internal_url.replace(/^http:\/\//, "https://")
            : `https://${publicIp || onPremUrlHost}`;
  const sshServer =
    providerId === "gcp" && publicIp
      ? `${publicIp}:${sshPort}`
      : (row.ssh_server ?? `${publicIp || onPremUrlHost}:${sshPort}`);
  const dataDir = "/mnt/cocalc/data";
  const envFile = "/etc/cocalc/project-host.env";
  const dataDiskCandidates = dataDiskDevices || "none";
  let tlsHostname = publicIp || onPremUrlHost;
  const tlsEnabled = useOnPremSettings ? false : !tunnelEnabled;
  if (!publicUrl.includes("$")) {
    try {
      tlsHostname = new URL(publicUrl).hostname || publicIp || onPremUrlHost;
    } catch {
      tlsHostname = publicIp || onPremUrlHost;
    }
  }

  const projectHostRoot = "/opt/cocalc/project-host";
  const projectHostBundlesRoot = `${projectHostRoot}/bundles`;
  const projectHostBundleDir = `${projectHostBundlesRoot}/${projectHostVersion}`;
  const projectHostCurrent = `${projectHostRoot}/current`;
  const projectHostBin = `${projectHostRoot}/bin/project-host`;

  const bindHost = useOnPremSettings ? onPremBindHost : "0.0.0.0";
  const isLoopbackBindHost =
    bindHost === "localhost" ||
    bindHost === "::1" ||
    bindHost.startsWith("127.");
  const backupParallelRaw =
    metadata.backup_max_parallel ?? machine.metadata?.backup_max_parallel;
  const backupParallelParsed = Number(backupParallelRaw);
  const backupParallel =
    Number.isFinite(backupParallelParsed) && backupParallelParsed > 0
      ? Math.max(1, Math.min(100, Math.floor(backupParallelParsed)))
      : undefined;
  const devGcpReverseTunnel =
    providerId === "gcp" && isDevGcpReverseTunnelEnabled();
  const tunneledMasterConatServer = devGcpReverseTunnel
    ? `http://127.0.0.1:${process.env.COCALC_ONPREM_MASTER_CONAT_TUNNEL_LOCAL_PORT ?? ONPREM_MASTER_CONAT_TUNNEL_LOCAL_PORT}`
    : undefined;

  const envLines = [
    `MASTER_CONAT_SERVER=${masterAddress}`,
    `PROJECT_HOST_ID=${row.id}`,
    `PROJECT_HOST_NAME=${row.name ?? row.id}`,
    `PROJECT_HOST_REGION=${row.region ?? ""}`,
    `PROJECT_HOST_ZONE=${metadata.runtime?.zone ?? machine.zone ?? ""}`,
    `PROJECT_HOST_CLOUD_PROVIDER=${providerId ?? ""}`,
    `COCALC_PROJECT_HOST_CLOUD_PROVIDER=${providerId ?? ""}`,
    `PROJECT_HOST_PUBLIC_URL=${publicUrl}`,
    `PROJECT_HOST_INTERNAL_URL=${internalUrl}`,
    `PROJECT_HOST_SSH_SERVER=${sshServer}`,
    `PROJECT_RUNNER_NAME=0`,
    `COCALC_FILE_SERVER_MOUNTPOINT=/mnt/cocalc`,
    `DATA=${dataDir}`,
    `COCALC_DATA=${dataDir}`,
    `COCALC_LITE_SQLITE_FILENAME=${dataDir}/sqlite.db`,
    `COCALC_PROJECT_BUNDLES=${projectBundlesRoot}`,
    `COCALC_PROJECT_TOOLS=${toolsRoot}/current`,
    `COCALC_BIN_PATH=${toolsRoot}/current`,
    `COCALC_SYNC_PROJECTS=/mnt/cocalc/project-[project_id]/.local/share/cocalc/persist`,
    `COCALC_BTRFS_IMAGE_GB=${imageSizeGb}`,
    `COCALC_BTRFS_ROOT_RESERVE_GB=${rootReserveGb}`,
    `COCALC_SHARED_SCRATCH_ENABLED=${sharedScratchEnabled ? "1" : "0"}`,
    `COCALC_SHARED_SCRATCH_HOST_MOUNT=${sharedScratchHostMount}`,
    `COCALC_SHARED_SCRATCH_PROJECT_MOUNT=${sharedScratchProjectMount}`,
    `COCALC_PROJECT_HOST_SOFTWARE_BASE_URL=${softwareBaseUrl}`,
    `COCALC_PROJECT_HOST_BUNDLE_ROOT=${projectHostBundlesRoot}`,
    `COCALC_PROJECT_HOST_CURRENT=${projectHostCurrent}`,
    `COCALC_PROJECT_HOST_BIN=${projectHostBin}`,
    `COCALC_PROJECT_HOST_RUNTIME_USER=${runtimeUser}`,
    `TMPDIR=/mnt/cocalc/data/tmp`,
    `TMP=/mnt/cocalc/data/tmp`,
    `TEMP=/mnt/cocalc/data/tmp`,
    `COCALC_PROJECT_HOST_HTTPS=${tlsEnabled ? "1" : "0"}`,
    `HOST=${bindHost}`,
    `PORT=${port}`,
    `DEBUG=cocalc:*`,
    `DEBUG_CONSOLE=yes`,
    `COCALC_SSH_SERVER=0.0.0.0:${sshPort}`,
  ];
  if (directHttpsEnabled) {
    envLines.push(`COCALC_PROJECT_HOST_DIRECT_HTTPS_PORT=443`);
    envLines.push(
      `COCALC_PROJECT_HOST_DIRECT_HTTPS_HOSTNAME=${directHttpsHostname}`,
    );
  }
  if (!isLoopbackBindHost) {
    // Current project-host cloud bootstrap defaults to non-loopback binding.
    // Keep startup explicit and deterministic under network policy guard.
    envLines.push(`COCALC_ALLOW_INSECURE_HTTP_MODE=true`);
  }
  if (isSelfHost) {
    envLines.push(`COCALC_SELF_HOST_MODE=${effectiveSelfHostMode ?? "local"}`);
  }
  if (devGcpReverseTunnel && tunneledMasterConatServer) {
    envLines.push(`COCALC_DEV_GCP_REVERSE_TUNNEL=1`);
    envLines.push(`COCALC_BOOTSTRAP_MASTER_CONAT_SERVER=${masterAddress}`);
    envLines.push(
      `COCALC_TUNNELED_MASTER_CONAT_SERVER=${tunneledMasterConatServer}`,
    );
  }
  if (backupParallel != null) {
    envLines.push(`COCALC_PROJECT_HOST_BACKUP_MAX_PARALLEL=${backupParallel}`);
  }
  if (tlsEnabled) {
    envLines.push(`COCALC_PROJECT_HOST_HTTPS_HOSTNAME=${tlsHostname}`);
  }
  envLines.push(
    `COCALC_PROJECT_HOST_MANAGED_EGRESS_MODE=${providerId === "gcp" ? "enforce" : "off"}`,
  );
  envLines.push(`COCALC_PROJECT_HOST_CPU_USAGE_MODE=observe`);
  // Per-project content origin (trust-free step 6).  Written to the env file
  // that both the host and its router daemon load, so it survives respawns.
  const projectContentDomain = resolveProjectContentDomain(serverSettings);
  if (projectContentDomain) {
    envLines.push(`COCALC_PROJECT_CONTENT_DOMAIN=${projectContentDomain}`);
  }
  envLines.push(
    `COCALC_PROJECT_HOST_STORAGE_ADMISSION_MODE=${resolveBootstrapStorageAdmissionMode(metadata)}`,
  );
  const examHostname = buildExamHostname({
    hostHostname: tunnel?.hostname,
  });
  const cloudflaredProtocol = (() => {
    const value = `${row.metadata?.cloudflared_protocol ?? "auto"}`
      .trim()
      .toLowerCase();
    return ["auto", "quic", "http2"].includes(value)
      ? (value as "auto" | "quic" | "http2")
      : "auto";
  })();
  const cloudflaredGracePeriodSeconds = Math.max(
    1,
    Math.min(
      30,
      Math.floor(Number(row.metadata?.cloudflared_grace_period_seconds) || 10),
    ),
  );

  const cloudflaredConfig: BootstrapScripts["cloudflaredConfig"] = (() => {
    if (tunnel && tunnelEnabled) {
      const hasCredentials = Boolean(
        tunnel.account_id && tunnel.id && tunnel.name && tunnel.tunnel_secret,
      );
      const useToken = !hasCredentials && Boolean(tunnel.token);
      if (!hasCredentials && !useToken) {
        logger.warn("cloudflare tunnel missing credentials and token", {
          host_id: row.id,
          tunnel_id: tunnel.id,
        });
      }
      const creds = hasCredentials
        ? JSON.stringify({
            AccountTag: tunnel.account_id,
            TunnelID: tunnel.id,
            TunnelName: tunnel.name,
            TunnelSecret: tunnel.tunnel_secret,
          })
        : undefined;
      return {
        enabled: true,
        hostname: tunnel.hostname,
        examHostname,
        port,
        sshHostname: tunnel.ssh_hostname,
        sshPort,
        token: useToken ? tunnel.token : undefined,
        tunnelId: tunnel.id,
        credsJson: creds,
        protocol: cloudflaredProtocol,
        gracePeriodSeconds: cloudflaredGracePeriodSeconds,
      };
    }
    return { enabled: false };
  })();

  return {
    expectedOs: targetPlatform.os,
    expectedArch: targetPlatform.arch,
    bootstrapSelector,
    bootstrapPyUrl,
    bootstrapPyShaUrl,
    publicUrl,
    internalUrl,
    sshServer,
    bootstrapUser,
    runtimeUser,
    hasGpu,
    imageSizeGb,
    rootReserveGb,
    dataDiskDevices,
    dataDiskCandidates,
    sharedScratchEnabled,
    sharedScratchDiskDevices,
    sharedScratchHostMount,
    sharedScratchProjectMount,
    projectIoCapacity,
    projectIoPolicy,
    envFile,
    envLines,
    nodeVersion,
    projectHostBundleUrl,
    projectHostBundleSha256,
    projectHostBundleRemote,
    projectHostBundleDir,
    projectHostBundlesRoot,
    projectHostCurrent,
    projectHostBin,
    projectHostVersion,
    projectHostFallbackManifestUrl:
      resolvedHostBundle.fallbackManifestUrl ?? "",
    containerRuntimeUrl,
    containerRuntimeSha256,
    containerRuntimeRoot,
    containerRuntimeDir,
    containerRuntimeRemote,
    containerRuntimeVersion,
    containerRuntimeFallbackManifestUrl:
      resolvedContainerRuntime.fallbackManifestUrl ?? "",
    projectBundleUrl,
    projectBundleSha256,
    projectBundlesRoot,
    projectBundleDir,
    projectBundleRemote,
    projectBundleVersion,
    projectBundleFallbackManifestUrl:
      resolvedProjectBundle.fallbackManifestUrl ?? "",
    toolsManifestUrl,
    toolsUrl,
    toolsSha256,
    toolsRoot,
    toolsDir,
    toolsRemote,
    toolsVersion,
    toolsFallbackManifestUrl: resolvedTools.fallbackManifestUrl ?? "",
    tunnel,
    cloudflaredConfig,
  };
}

// Root runs bootstrap.py from here and reads its state (host facts, the desired
// state with the bootstrap token) from here, so nothing on its path may belong
// to the runtime user. /var/lib is root's, and this directory is outside every
// root the storage wrapper lets the runtime user change.
export const BOOTSTRAP_STATE_ROOT = "/var/lib/cocalc-host-bootstrap";

// Defines the state paths, makes sure they are root's own 0700 directories
// (exiting if not), and decides between first boot and reconcile from markers
// only root can write.
function bootstrapStateRootBlock(): string {
  return `BOOTSTRAP_STATE_ROOT="${BOOTSTRAP_STATE_ROOT}"
BOOTSTRAP_DIR="$BOOTSTRAP_STATE_ROOT/bootstrap"
BOOTSTRAP_TMP="$BOOTSTRAP_STATE_ROOT/tmp"
BOOTSTRAP_LOG="$BOOTSTRAP_DIR/bootstrap.log"
require_bootstrap_state_dirs() {
  local dir parent
  parent="$(stat -c '%u:%a' /var/lib)"
  if [ -L /var/lib ] || [ "\${parent%%:*}" != "0" ] || [ $(( 8#\${parent#*:} & 8#022 )) -ne 0 ]; then
    echo "bootstrap: refusing bootstrap state: /var/lib is not root's" >&2
    return 1
  fi
  for dir in "$BOOTSTRAP_STATE_ROOT" "$BOOTSTRAP_DIR" "$BOOTSTRAP_TMP"; do
    if [ -L "$dir" ]; then
      echo "bootstrap: refusing bootstrap state dir $dir: a symlink" >&2
      return 1
    fi
    install -d -o root -g root -m 0700 "$dir"
    if [ -L "$dir" ] || [ "$(stat -c '%u:%g %a %F' "$dir")" != "0:0 700 directory" ]; then
      echo "bootstrap: refusing bootstrap state dir $dir: not root's 0700 directory" >&2
      return 1
    fi
  done
}
if ! require_bootstrap_state_dirs; then
  exit 1
fi
# Only root can have written the markers that count: the one in the state
# root, or (older hosts) /var/lib/cocalc/.bootstrap_done, but only while that
# directory is root's alone (it was the runtime user's before release r19).
# The data disk's marker is in a directory the runtime user owns: it decides
# nothing.
legacy_bootstrap_done_marker_is_roots() {
  local marker="/var/lib/cocalc/.bootstrap_done"
  local dir="\${marker%/*}" info
  [ -f "$marker" ] && [ ! -L "$marker" ] && [ ! -L "$dir" ] || return 1
  info="$(stat -c '%u:%g:%a' "$dir")"
  [ "\${info%:*}" = "0:0" ] && [ $(( 8#\${info##*:} & 8#022 )) -eq 0 ] || return 1
  info="$(stat -c '%u:%h:%a' "$marker")"
  [ "\${info%:*}" = "0:1" ] && [ $(( 8#\${info##*:} & 8#022 )) -eq 0 ]
}
BOOTSTRAP_ALREADY_DONE=0
if [ -f "$BOOTSTRAP_STATE_ROOT/.bootstrap_done" ] && [ ! -L "$BOOTSTRAP_STATE_ROOT/.bootstrap_done" ]; then
  BOOTSTRAP_ALREADY_DONE=1
elif legacy_bootstrap_done_marker_is_roots; then
  BOOTSTRAP_ALREADY_DONE=1
elif [ -e /var/lib/cocalc/.bootstrap_done ] || [ -e /mnt/cocalc/data/.bootstrap_done ]; then
  echo "bootstrap: ignoring a bootstrap marker that is not root's alone"
fi`;
}

// The CA file goes in the verified state root under a fresh name, then is
// renamed into place: a fixed name in /tmp could be a planted symlink.
function bootstrapCaCertBlock(
  caCert: string | undefined,
  definePathWhenAbsent: boolean,
): string {
  if (!caCert) {
    return definePathWhenAbsent
      ? `BOOTSTRAP_CACERT_PATH=""
CURL_CACERT_ARG=""`
      : `CURL_CACERT_ARG=""`;
  }
  return `BOOTSTRAP_CACERT_PATH="$BOOTSTRAP_STATE_ROOT/bootstrap-ca.pem"
BOOTSTRAP_CACERT_TMP="$(umask 077 && mktemp "$BOOTSTRAP_STATE_ROOT/.bootstrap-ca.XXXXXX")"
cat <<'EOF_COCALC_BOOTSTRAP_CA' > "$BOOTSTRAP_CACERT_TMP"
${caCert}
EOF_COCALC_BOOTSTRAP_CA
mv -f "$BOOTSTRAP_CACERT_TMP" "$BOOTSTRAP_CACERT_PATH"
CURL_CACERT_ARG="--cacert $BOOTSTRAP_CACERT_PATH"
`;
}

// What the bay runs over ssh (as the ssh user, script on stdin) to reconcile a
// host: root decodes the launcher into a fresh name in the root-only state
// dir and runs it in the background. The ssh user writes nothing, and nothing
// root opens is under a directory the runtime user owns. Root logs to the
// state dir only (the cumulative log, and this run's own log); the copy that
// "cocalc host logs" reads is written by the runtime user itself (so a
// planted path there gains nothing), fed by a separate follower of this
// run's log. The runtime user can stall or kill its copy, but that only
// blocks the follower, never the reconcile; and both are ended a few seconds
// after the reconcile (TERM, then KILL), or at RECONCILE_LOG_COPY_TIMEOUT.
const RECONCILE_LOG_COPY_TIMEOUT = "1h";
const RECONCILE_LOG_COPY_KILL_AFTER = "30s";

export function buildBootstrapReconcileSshScript({
  launcher,
  scope,
  runtimeUser = projectHostRuntimeUser(),
}: {
  launcher: string;
  scope: "full" | "helpers" | "environment";
  runtimeUser?: string;
}): string {
  if (!["full", "helpers", "environment"].includes(scope)) {
    throw new Error(`invalid bootstrap reconcile scope: ${scope}`);
  }
  if (!/^[a-z_][a-z0-9_-]*$/.test(runtimeUser)) {
    throw new Error(`invalid runtime user: ${runtimeUser}`);
  }
  const encoded = Buffer.from(launcher, "utf8").toString("base64");
  return `set -euo pipefail
sudo -n env COCALC_BOOTSTRAP_RECONCILE_SCOPE=${scope} bash -s <<'EOF_COCALC_RECONCILE_ROOT'
set -euo pipefail
${bootstrapStateRootBlock()}
RECONCILE_LOG="$BOOTSTRAP_DIR/bootstrap-reconcile.log"
RECONCILE_LAUNCHER="$(umask 077 && mktemp "$BOOTSTRAP_DIR/reconcile-launcher.XXXXXX")"
base64 -d > "$RECONCILE_LAUNCHER" <<'EOF_COCALC_RECONCILE_LAUNCHER'
${encoded}
EOF_COCALC_RECONCILE_LAUNCHER
RECONCILE_RUN_LOG="$(umask 077 && mktemp "$BOOTSTRAP_DIR/reconcile-run.XXXXXX")"
nohup bash -c '
  (bash "$1" 2>&1 | tee -a "$2" > "$4") &
  pid=$!
  exec 3> >(exec timeout --kill-after=${RECONCILE_LOG_COPY_KILL_AFTER} ${RECONCILE_LOG_COPY_TIMEOUT} runuser -u "$3" -- sh -c "mkdir -p /mnt/cocalc/data/logs && cat >> /mnt/cocalc/data/logs/bootstrap-reconcile.log" >/dev/null 2>&1)
  copy=$!
  timeout --kill-after=${RECONCILE_LOG_COPY_KILL_AFTER} ${RECONCILE_LOG_COPY_TIMEOUT} tail -c +1 -f --pid="$pid" "$4" >&3 2>/dev/null &
  follower=$!
  exec 3>&-
  wait "$pid"
  rm -f "$1"
  # The follower ends by itself just after the reconcile. A copy that stopped
  # reading would keep it (and itself) until the timeout, so after a few
  # seconds both are ended: TERM (and CONT) from timeout, KILL 30 s later.
  # This shell stays until they are gone: exiting at once orphans their
  # process groups, and HUP and CONT from the kernel then race the TERM.
  for p in "$follower" "$copy"; do
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$p" 2>/dev/null || break
      sleep 0.5
    done
    kill "$p" 2>/dev/null
  done
  for p in "$follower" "$copy"; do
    while kill -0 "$p" 2>/dev/null; do sleep 0.5; done
  done
  rm -f "$4"
' reconcile "$RECONCILE_LAUNCHER" "$RECONCILE_LOG" ${runtimeUser} "$RECONCILE_RUN_LOG" </dev/null >/dev/null 2>&1 &
echo "started bootstrap reconcile pid=$! log=$RECONCILE_LOG"
EOF_COCALC_RECONCILE_ROOT
`;
}

export async function buildBootstrapScriptWithStatus(
  row: ProjectHostRow,
  token: string,
  baseUrl: string,
  caCert?: string,
): Promise<string> {
  const statusUrl = `${baseUrl}/project-host/bootstrap/status`;
  const conatUrl = `${baseUrl}/project-host/bootstrap/conat`;
  const caCertBlock = bootstrapCaCertBlock(caCert, true);
  const scripts = await buildBootstrapScripts(row, {
    publicIpOverride: "$PUBLIC_IP",
    launchpadBaseUrl: baseUrl,
  });
  if (!scripts.projectHostBundleUrl) {
    throw new Error("project host bundle URL not configured");
  }
  const aptPackagesJson = JSON.stringify([
    "podman",
    "btrfs-progs",
    "uidmap",
    "slirp4netns",
    "passt",
    "catatonit",
    "fuse-overlayfs",
    "curl",
    "xz-utils",
    "rsync",
    "ripgrep",
    "vim",
    "crun",
    "cron",
    "chrony",
    "unattended-upgrades",
    "libatomic1",
    "libcap2-bin",
    "cloud-guest-utils",
    // the persist server's page-cache helper (finding 028); bootstrap.py and
    // its units use /usr/bin/python3 too
    "python3",
  ]);
  const envLinesJson = JSON.stringify(scripts.envLines);
  const cloudflaredJson = JSON.stringify(
    scripts.cloudflaredConfig ?? { enabled: false },
  );
  const preferredBootstrapUser =
    scripts.bootstrapUser && scripts.bootstrapUser !== "root"
      ? scripts.bootstrapUser
      : "";
  return `#!/bin/bash
set -euo pipefail
BOOTSTRAP_TOKEN="${token}"
STATUS_URL="${statusUrl}"
CONAT_URL="${conatUrl}"
BOOTSTRAP_USER="\${SUDO_USER:-}"
PREFERRED_BOOTSTRAP_USER="${preferredBootstrapUser}"
if [ -z "$BOOTSTRAP_USER" ]; then
  BOOTSTRAP_USER="$(id -un 2>/dev/null || true)"
fi
if [ -z "$BOOTSTRAP_USER" ]; then
  BOOTSTRAP_USER="root"
fi
if [ -n "$PREFERRED_BOOTSTRAP_USER" ] && [ "$BOOTSTRAP_USER" = "root" ]; then
  BOOTSTRAP_USER="$PREFERRED_BOOTSTRAP_USER"
fi
BOOTSTRAP_HOME="$(getent passwd "$BOOTSTRAP_USER" | cut -d: -f6 || true)"
if [ -z "$BOOTSTRAP_HOME" ] && [ -n "$HOME" ]; then
  BOOTSTRAP_HOME="$HOME"
fi
if [ -z "$BOOTSTRAP_HOME" ]; then
  BOOTSTRAP_HOME="/root"
fi
BOOTSTRAP_ROOT="$BOOTSTRAP_HOME/cocalc-host"
${bootstrapStateRootBlock()}
BOOTSTRAP_PY_URL="${scripts.bootstrapPyUrl}"
BOOTSTRAP_PY_SHA_URL="${scripts.bootstrapPyShaUrl}"
BOOTSTRAP_PY_FALLBACK_URL="${baseUrl}/project-host/bootstrap.py"
${caCertBlock}
if [ -z "\${PUBLIC_IP+x}" ]; then
  PUBLIC_IP='$PUBLIC_IP'
fi

report_status() {
  local status="$1"
  local message="\${2:-}"
  local payload
  json_escape() {
    local s="\$1"
    s="\${s//\\\\/\\\\\\\\}"
    s="\${s//\"/\\\\\"}"
    s="\${s//$'\\n'/\\\\n}"
    s="\${s//$'\\r'/\\\\r}"
    s="\${s//$'\\t'/\\\\t}"
    printf '%s' "\$s"
  }
  if [ -n "$message" ]; then
    local esc
    esc="$(json_escape "$message")"
    printf -v payload '{"status":"%s","message":"%s"}' "$status" "$esc"
  else
    printf -v payload '{"status":"%s"}' "$status"
  fi
  curl -fsSL $CURL_CACERT_ARG -X POST -H "Authorization: Bearer $BOOTSTRAP_TOKEN" -H "Content-Type: application/json" \
    --data "$payload" \
    "$STATUS_URL" >/dev/null || true
}

bootstrap_log_tail() {
  if [ -f "$BOOTSTRAP_LOG" ]; then
    tail -n 80 "$BOOTSTRAP_LOG" 2>/dev/null | tr -d '\\r'
  fi
}

on_error() {
  local code="$1"
  local line="$2"
  report_status "error" "bootstrap failed (exit \${code}) at line \${line}"
}
trap 'on_error "$?" "$LINENO"' ERR

# The state stays root's (no chown to the bootstrap user)
if ! require_bootstrap_state_dirs; then
  report_status "error" "bootstrap state directory is not root's"
  exit 1
fi

cat <<EOF_COCALC_BOOTSTRAP_HOST_FACTS > "$BOOTSTRAP_DIR/bootstrap-host-facts.json"
{
  "bootstrap_user": "$BOOTSTRAP_USER",
  "bootstrap_home": "$BOOTSTRAP_HOME",
  "bootstrap_root": "$BOOTSTRAP_ROOT",
  "bootstrap_dir": "$BOOTSTRAP_DIR",
  "bootstrap_tmp": "$BOOTSTRAP_TMP",
  "log_file": "$BOOTSTRAP_LOG",
  "expected_os": "${scripts.expectedOs}",
  "expected_arch": "${scripts.expectedArch}",
  "has_gpu": ${scripts.hasGpu ? "true" : "false"},
  "runtime_user": "${scripts.runtimeUser}",
  "env_file": "${scripts.envFile}",
  "data_disk_devices": "${scripts.dataDiskDevices}",
  "data_disk_candidates": "${scripts.dataDiskCandidates}",
  "shared_scratch_disk_devices": "${scripts.sharedScratchDiskDevices}",
  "project_host_bundle_root": "${scripts.projectHostBundlesRoot}",
  "container_runtime_root": "${scripts.containerRuntimeRoot}",
  "project_bundle_root": "${scripts.projectBundlesRoot}",
  "tools_root": "${scripts.toolsRoot}"
}
EOF_COCALC_BOOTSTRAP_HOST_FACTS

cat <<EOF_COCALC_BOOTSTRAP_DESIRED_STATE > "$BOOTSTRAP_DIR/bootstrap-desired-state.json"
{
  "image_size_gb_raw": "${scripts.imageSizeGb}",
  "root_reserve_gb_raw": "${scripts.rootReserveGb}",
  "apt_packages": ${aptPackagesJson},
  "env_lines": ${envLinesJson},
  "node_version": "${scripts.nodeVersion}",
  "bootstrap_done_paths": ["${BOOTSTRAP_STATE_ROOT}/.bootstrap_done"],
  "shared_scratch": {
    "enabled": ${scripts.sharedScratchEnabled ? "true" : "false"},
    "mount": "${scripts.sharedScratchHostMount}",
    "project_mount": "${scripts.sharedScratchProjectMount}",
    "filesystem": "ext4"
  },
  "project_io_capacity": ${JSON.stringify(scripts.projectIoCapacity)},
  "project_io_policy": ${JSON.stringify(scripts.projectIoPolicy)},
  "bootstrap": {
    "selector": "${scripts.bootstrapSelector}",
    "url": "${scripts.bootstrapPyUrl}"
  },
  "bootstrap_connection": {
    "conat_url": "$CONAT_URL",
    "status_url": "$STATUS_URL",
    "bootstrap_token": "$BOOTSTRAP_TOKEN",
    "ca_cert_path": "$BOOTSTRAP_CACERT_PATH"
  },
  "project_host_bundle": {
    "url": "${scripts.projectHostBundleUrl}",
    "sha256": "${scripts.projectHostBundleSha256}",
    "remote": "${scripts.projectHostBundleRemote}",
    "root": "${scripts.projectHostBundlesRoot}",
    "dir": "${scripts.projectHostBundleDir}",
    "current": "${scripts.projectHostCurrent}",
    "version": "${scripts.projectHostVersion}",
    "fallback_manifest_url": "${scripts.projectHostFallbackManifestUrl}"
  },
  "container_runtime_bundle": {
    "url": "${scripts.containerRuntimeUrl}",
    "sha256": "${scripts.containerRuntimeSha256}",
    "remote": "${scripts.containerRuntimeRemote}",
    "root": "${scripts.containerRuntimeRoot}",
    "dir": "${scripts.containerRuntimeDir}",
    "current": "${scripts.containerRuntimeRoot}/current",
    "version": "${scripts.containerRuntimeVersion}",
    "fallback_manifest_url": "${scripts.containerRuntimeFallbackManifestUrl}"
  },
  "project_bundle": {
    "url": "${scripts.projectBundleUrl}",
    "sha256": "${scripts.projectBundleSha256}",
    "remote": "${scripts.projectBundleRemote}",
    "root": "${scripts.projectBundlesRoot}",
    "dir": "${scripts.projectBundleDir}",
    "current": "${scripts.projectBundlesRoot}/current",
    "version": "${scripts.projectBundleVersion}",
    "fallback_manifest_url": "${scripts.projectBundleFallbackManifestUrl}"
  },
  "tools_bundle": {
    "manifest_url": "${scripts.toolsManifestUrl}",
    "url": "${scripts.toolsUrl}",
    "sha256": "${scripts.toolsSha256}",
    "remote": "${scripts.toolsRemote}",
    "root": "${scripts.toolsRoot}",
    "dir": "${scripts.toolsDir}",
    "current": "${scripts.toolsRoot}/current",
    "version": "${scripts.toolsVersion}",
    "fallback_manifest_url": "${scripts.toolsFallbackManifestUrl}"
  },
  "cloudflared": ${cloudflaredJson}
}
EOF_COCALC_BOOTSTRAP_DESIRED_STATE

# Downloads to a new name in the root-only state dir (from the software URL,
# or the bay's token-authenticated fallback), checks the sha256 of exactly
# those bytes against the published one either way, and only then replaces
# bootstrap.py. Any failure keeps the previous bootstrap.py and returns nonzero.
download_bootstrap_py() {
  local target="$BOOTSTRAP_DIR/bootstrap.py"
  local fresh="$BOOTSTRAP_DIR/bootstrap.py.new"
  local expected actual
  [ -n "$BOOTSTRAP_PY_URL" ] || return 1
  [ -n "$BOOTSTRAP_PY_SHA_URL" ] || return 1
  require_bootstrap_state_dirs || return 1
  rm -f "$fresh"
  if ! curl -fsSL "$BOOTSTRAP_PY_URL" -o "$fresh"; then
    if [ -z "$BOOTSTRAP_PY_FALLBACK_URL" ] || ! curl -fsSL $CURL_CACERT_ARG -H "Authorization: Bearer $BOOTSTRAP_TOKEN" "$BOOTSTRAP_PY_FALLBACK_URL" -o "$fresh"; then
      rm -f "$fresh"
      return 1
    fi
  fi
  expected="$(curl -fsSL "$BOOTSTRAP_PY_SHA_URL" | awk 'NR == 1 { print $1 }')" || expected=""
  actual="$(sha256sum "$fresh" | awk '{ print $1 }')"
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    echo "bootstrap: bootstrap.py sha256 does not match the published one (or it is unavailable)" >&2
    rm -f "$fresh"
    return 1
  fi
  chmod 0700 "$fresh"
  mv -f "$fresh" "$target"
}

if download_bootstrap_py; then
  echo "bootstrap: downloaded bootstrap.py"
else
  echo "bootstrap: failed to download bootstrap.py"
  report_status "error" "bootstrap.py download failed"
  exit 1
fi
if ! require_bootstrap_state_dirs; then
  report_status "error" "bootstrap state directory is not root's"
  exit 1
fi

if [ "$BOOTSTRAP_ALREADY_DONE" = "1" ]; then
  # The control plane always names a scope. Without one this is the cloud
  # provider's startup script at boot, after systemd already started the
  # project-host stack: only restart it if the reconcile changed its software.
  if BOOTSTRAP_RECONCILE_SCOPE="$(printenv COCALC_BOOTSTRAP_RECONCILE_SCOPE 2>/dev/null)"; then
    BOOTSTRAP_RECONCILE_RESTART_ARG=""
  else
    BOOTSTRAP_RECONCILE_SCOPE="full"
    BOOTSTRAP_RECONCILE_RESTART_ARG="--restart-if-changed"
  fi
  case "$BOOTSTRAP_RECONCILE_SCOPE" in
    full)
      echo "bootstrap: already complete; reconciling host software"
      python3 -I "$BOOTSTRAP_DIR/bootstrap.py" reconcile --bootstrap-dir "$BOOTSTRAP_DIR" $BOOTSTRAP_RECONCILE_RESTART_ARG
      ;;
    helpers)
      echo "bootstrap: already complete; reconciling privileged host helpers only"
      python3 -I "$BOOTSTRAP_DIR/bootstrap.py" helpers --bootstrap-dir "$BOOTSTRAP_DIR"
      ;;
    environment)
      echo "bootstrap: already complete; reconciling managed project-host environment only"
      python3 -I "$BOOTSTRAP_DIR/bootstrap.py" environment --bootstrap-dir "$BOOTSTRAP_DIR"
      ;;
    *)
      echo "bootstrap: invalid reconcile scope: $BOOTSTRAP_RECONCILE_SCOPE" >&2
      exit 2
      ;;
  esac
  exit 0
fi

report_status "running" "Preparing bootstrap environment"
python3 -I "$BOOTSTRAP_DIR/bootstrap.py" --bootstrap-dir "$BOOTSTRAP_DIR"
report_status "done" "Bootstrap completed"
cat <<'EOF_COCALC_DEPROVISION' > "$BOOTSTRAP_ROOT/bin/deprovision.sh"
#!/usr/bin/env bash
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo bash "$0" "$@"
  fi
  echo "deprovision.sh must be run as root (sudo required)" >&2
  exit 1
fi
force=0
uninstall_connector=1
while [ "$#" -gt 0 ]; do
  case "$1" in
    --force) force=1 ;;
    --uninstall-connector) uninstall_connector=1 ;;
    --keep-connector) uninstall_connector=0 ;;
    --help)
      echo "Usage: deprovision.sh [--force] [--uninstall-connector|--keep-connector]"
      exit 0
      ;;
  esac
  shift
done
if [ "$force" -ne 1 ]; then
  read -r -p "This will delete ALL CoCalc data on this host. Continue? [y/N] " ans
  case "$ans" in
    y|Y|yes|YES) ;;
    *) echo "aborted"; exit 1 ;;
  esac
fi
RUNTIME_USER="${scripts.runtimeUser}"
BOOTSTRAP_USER="\${SUDO_USER:-}"
PREFERRED_BOOTSTRAP_USER="${preferredBootstrapUser}"
if [ -z "$BOOTSTRAP_USER" ]; then
  BOOTSTRAP_USER="$(id -un 2>/dev/null || true)"
fi
if [ -z "$BOOTSTRAP_USER" ]; then
  BOOTSTRAP_USER="root"
fi
if [ -n "$PREFERRED_BOOTSTRAP_USER" ] && [ "$BOOTSTRAP_USER" = "root" ]; then
  BOOTSTRAP_USER="$PREFERRED_BOOTSTRAP_USER"
fi
RUNTIME_UID="$(id -u "$RUNTIME_USER" 2>/dev/null || echo "")"
BOOTSTRAP_UID="$(id -u "$BOOTSTRAP_USER" 2>/dev/null || echo "")"
BOOTSTRAP_HOME="$(getent passwd "$BOOTSTRAP_USER" | cut -d: -f6 || true)"
if [ -z "$BOOTSTRAP_HOME" ] && [ -n "$HOME" ]; then
  BOOTSTRAP_HOME="$HOME"
fi
if [ -z "$BOOTSTRAP_HOME" ]; then
  BOOTSTRAP_HOME="/root"
fi
LOG_STAMP="$(date -u +%Y%m%d-%H%M%S)"
DEPROVISION_LOG="$BOOTSTRAP_HOME/cocalc-deprovision-$LOG_STAMP.log"
DEPROVISION_LOG_LATEST="$BOOTSTRAP_HOME/cocalc-deprovision.log"
if ! touch "$DEPROVISION_LOG" 2>/dev/null; then
  DEPROVISION_LOG="/tmp/cocalc-deprovision-$LOG_STAMP.log"
  DEPROVISION_LOG_LATEST=""
  touch "$DEPROVISION_LOG" || true
fi
chmod 600 "$DEPROVISION_LOG" >/dev/null 2>&1 || true
if [ -n "$DEPROVISION_LOG_LATEST" ]; then
  ln -sfn "$DEPROVISION_LOG" "$DEPROVISION_LOG_LATEST" >/dev/null 2>&1 || true
fi
if command -v tee >/dev/null 2>&1; then
  exec > >(tee -a "$DEPROVISION_LOG") 2>&1
else
  exec >>"$DEPROVISION_LOG" 2>&1
fi
echo "[$(date -u +%FT%TZ)] cocalc deprovision starting"
echo "[$(date -u +%FT%TZ)] log_file=$DEPROVISION_LOG"
log_step() {
  echo "[$(date -u +%FT%TZ)] $*"
}
invoked_via_connector=0
if [ -r /proc/self/cgroup ] && grep -q 'cocalc-self-host-connector' /proc/self/cgroup 2>/dev/null; then
  invoked_via_connector=1
  log_step "detected invocation from cocalc-self-host-connector service"
fi
umount_with_timeout() {
  local target="$1"
  [ -n "$target" ] || return 0
  if ! mountpoint -q "$target" >/dev/null 2>&1; then
    return 0
  fi
  if command -v fuser >/dev/null 2>&1; then
    fuser -km "$target" >/dev/null 2>&1 || true
  fi
  if command -v timeout >/dev/null 2>&1; then
    timeout 10s umount "$target" >/dev/null 2>&1 || true
  else
    umount "$target" >/dev/null 2>&1 || true
  fi
  if mountpoint -q "$target" >/dev/null 2>&1; then
    if command -v timeout >/dev/null 2>&1; then
      timeout 10s umount -l "$target" >/dev/null 2>&1 || true
    else
      umount -l "$target" >/dev/null 2>&1 || true
    fi
  fi
  if mountpoint -q "$target" >/dev/null 2>&1; then
    log_step "WARNING: failed to unmount $target"
  else
    log_step "unmounted $target"
  fi
}
if [ -n "$RUNTIME_UID" ]; then
  export XDG_RUNTIME_DIR="/run/user/$RUNTIME_UID"
fi
ids="$(sudo -n -u "$RUNTIME_USER" -H env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" podman ps -a --filter "label=role=project" -q 2>/dev/null || true)"
if [ -n "$ids" ]; then
  for id in $ids; do
    if command -v timeout >/dev/null 2>&1; then
      timeout 30s sudo -n -u "$RUNTIME_USER" -H env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" podman rm -f -t 0 "$id" || true
    else
      sudo -n -u "$RUNTIME_USER" -H env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" podman rm -f -t 0 "$id" || true
    fi
  done
fi
# Only kill runtime user's node processes, so we do not kill the connector process
# that may be invoking this script.
if [ -n "$RUNTIME_USER" ]; then
  pkill -u "$RUNTIME_USER" -f /opt/cocalc/bin/node >/dev/null 2>&1 || true
fi
if [ -d /mnt/cocalc/data/cache/project-roots ]; then
  for m in /mnt/cocalc/data/cache/project-roots/*; do
    [ -d "$m" ] || continue
    umount_with_timeout "$m"
  done
fi
umount_with_timeout /mnt/cocalc
if [ -f /etc/fstab ]; then
  sed -i.bak '/cocalc-btrfs/d' /etc/fstab || true
fi
rm -f /var/lib/cocalc/cocalc.img /var/lib/cocalc/btrfs.img || true
rm -rf /mnt/cocalc || true
rm -f /btrfs || true
if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now cocalc-cloudflared.service >/dev/null 2>&1 || true
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
rm -rf /var/lib/cocalc /var/lib/cocalc-host-bootstrap /etc/cocalc /opt/cocalc || true
rm -f /usr/local/sbin/cocalc-runtime-storage \
      /usr/local/sbin/cocalc-mount-data \
      /usr/local/sbin/cocalc-cloudflared-ctl \
      /usr/local/sbin/cocalc-cloudflared-logs \
      /usr/local/sbin/cocalc-grow-btrfs \
      /usr/local/sbin/cocalc-nvidia-cdi || true
rm -f /etc/systemd/system/cocalc-cloudflared.service || true
rm -f /etc/cron.d/cocalc-project-host /etc/cron.d/cocalc-nvidia-cdi || true
rm -f /etc/containers/storage.conf || true
rm -f /etc/sudoers.d/cocalc-project-host-runtime || true
# Ensure runtime user can be deleted cleanly.
if [ -n "$RUNTIME_USER" ] && [ "$RUNTIME_USER" != "root" ]; then
  pkill -u "$RUNTIME_USER" >/dev/null 2>&1 || true
  if command -v loginctl >/dev/null 2>&1; then
    loginctl terminate-user "$RUNTIME_USER" >/dev/null 2>&1 || true
  fi
  sleep 1
  pkill -9 -u "$RUNTIME_USER" >/dev/null 2>&1 || true
fi
if [ "$uninstall_connector" -eq 1 ]; then
  # When invoked by the connector service itself, stopping that service here can
  # terminate this script before completion. In that case, keep the process alive
  # long enough for command ack/status updates, while still removing files.
  if [ "$invoked_via_connector" -eq 0 ]; then
    if command -v systemctl >/dev/null 2>&1; then
      if [ -n "$BOOTSTRAP_UID" ]; then
        sudo -n -u "$BOOTSTRAP_USER" -H env XDG_RUNTIME_DIR="/run/user/$BOOTSTRAP_UID" systemctl --user disable --now cocalc-self-host-connector.service >/dev/null 2>&1 || true
      else
        systemctl --user disable --now cocalc-self-host-connector.service >/dev/null 2>&1 || true
      fi
    fi
    if command -v launchctl >/dev/null 2>&1; then
      if [ -n "$BOOTSTRAP_USER" ] && [ "$BOOTSTRAP_USER" != "root" ]; then
        sudo -n -u "$BOOTSTRAP_USER" -H launchctl unload "$BOOTSTRAP_HOME/Library/LaunchAgents/com.cocalc.self-host-connector.plist" >/dev/null 2>&1 || true
      else
        launchctl unload "$BOOTSTRAP_HOME/Library/LaunchAgents/com.cocalc.self-host-connector.plist" >/dev/null 2>&1 || true
      fi
    fi
  else
    log_step "skipping connector stop/unload (invoked via connector); files will still be removed"
  fi
  rm -rf "$BOOTSTRAP_HOME/.config/cocalc-connector" || true
  rm -f "$BOOTSTRAP_HOME/.config/systemd/user/cocalc-self-host-connector.service" || true
  rm -f "$BOOTSTRAP_HOME/Library/LaunchAgents/com.cocalc.self-host-connector.plist" || true
  rm -f /usr/local/bin/cocalc-self-host-connector || true
  rm -rf "$BOOTSTRAP_HOME/cocalc-host" || true
fi
if [ -n "$RUNTIME_USER" ] && [ "$RUNTIME_USER" != "root" ] && [ "$RUNTIME_USER" != "$BOOTSTRAP_USER" ]; then
  if id "$RUNTIME_USER" >/dev/null 2>&1; then
    for attempt in 1 2 3; do
      if userdel -r "$RUNTIME_USER" >/dev/null 2>&1; then
        break
      fi
      pkill -9 -u "$RUNTIME_USER" >/dev/null 2>&1 || true
      sleep 1
    done
  fi
fi
echo "[$(date -u +%FT%TZ)] cocalc deprovision complete"
EOF_COCALC_DEPROVISION
sudo chmod +x "$BOOTSTRAP_ROOT/bin/deprovision.sh"
sudo chown "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$BOOTSTRAP_ROOT/bin/deprovision.sh"
SSH_UID=""
RUNTIME_DIR=""
ENV_FILE="/etc/cocalc/project-host.env"
if [ -f "$ENV_FILE" ]; then
  RUNTIME_DIR="$(grep '^COCALC_PODMAN_RUNTIME_DIR=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
fi
if [ -z "$RUNTIME_DIR" ] && [ -n "${scripts.runtimeUser}" ]; then
  SSH_UID="$(id -u "${scripts.runtimeUser}" 2>/dev/null || true)"
  if [ -n "$SSH_UID" ]; then
    RUNTIME_DIR="/mnt/cocalc/data/tmp/cocalc-podman-runtime-$SSH_UID"
  fi
fi
if [ -n "$RUNTIME_DIR" ]; then
  HOST_DIR="$BOOTSTRAP_HOME/cocalc-host"
  sudo mkdir -p "$HOST_DIR"
  cat <<EOF_COCALC_ENV > "$HOST_DIR/env.sh"
#!/usr/bin/env bash
export XDG_RUNTIME_DIR="$RUNTIME_DIR"
export COCALC_PODMAN_RUNTIME_DIR="$RUNTIME_DIR"
export CONTAINERS_CGROUP_MANAGER="cgroupfs"
EOF_COCALC_ENV
  sudo chmod +x "$HOST_DIR/env.sh"
  sudo chown "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$HOST_DIR/env.sh"
fi
cat <<'EOF_COCALC_AS_RUNTIME' > "$BOOTSTRAP_ROOT/bin/as-runtime"
#!/usr/bin/env bash
set -euo pipefail
RUNTIME_USER="${scripts.runtimeUser}"
if [ "$#" -eq 0 ]; then
  echo "Usage: as-runtime <command> [args...]" >&2
  exit 2
fi
if [ -n "$RUNTIME_USER" ] && [ "$(id -un)" != "$RUNTIME_USER" ]; then
  if ! command -v sudo >/dev/null 2>&1; then
    echo "as-runtime requires sudo when not already running as $RUNTIME_USER" >&2
    exit 1
  fi
  exec sudo -Hiu "$RUNTIME_USER" bash -lc 'if [ -f "$HOME/cocalc-host/env.sh" ]; then . "$HOME/cocalc-host/env.sh"; fi; exec "$@"' cocalc-as-runtime "$@"
fi
if [ -f "$HOME/cocalc-host/env.sh" ]; then
  . "$HOME/cocalc-host/env.sh"
fi
exec "$@"
EOF_COCALC_AS_RUNTIME
sudo chmod +x "$BOOTSTRAP_ROOT/bin/as-runtime"
sudo chown "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$BOOTSTRAP_ROOT/bin/as-runtime"
cat <<'EOF_COCALC_PODMAN_HELPER' > "$BOOTSTRAP_ROOT/bin/podman"
#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
exec "$SCRIPT_DIR/as-runtime" podman "$@"
EOF_COCALC_PODMAN_HELPER
sudo chmod +x "$BOOTSTRAP_ROOT/bin/podman"
sudo chown "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$BOOTSTRAP_ROOT/bin/podman"
cat <<'EOF_COCALC_PROJECT_EXEC' > "$BOOTSTRAP_ROOT/bin/project-exec"
#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 2 ]; then
  echo "Usage: project-exec <project-id|project-container-name> <command> [args...]" >&2
  exit 2
fi
project="$1"
shift
case "$project" in
  project-*) container="$project" ;;
  *) container="project-$project" ;;
esac
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
# A separate host runs project containers only with the pinned runtime, and
# an exec's cleanup takes the runtime of the exec's own invocation: pass it.
# The mode is the one project-host reads (its local env file); anything but
# exactly keep-id or separate is refused.
local_env=/etc/cocalc/project-host.local.env
mode=keep-id
if [ -e "$local_env" ]; then
  if [ ! -r "$local_env" ]; then
    echo "project-exec: can't read $local_env to find the runtime uid mode" >&2
    exit 1
  fi
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?COCALC_PROJECT_RUNTIME_UID_MODE=' "$local_env" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    # the value, without the quotes an env file may put around it
    mode="$(printf '%s' "\${line#*=}" | tr -d "\\"'")"
    [ -n "$mode" ] || mode=keep-id
  fi
fi
case "$mode" in
  keep-id) exec "$SCRIPT_DIR/as-runtime" podman exec "$container" "$@" ;;
  separate)
    exec "$SCRIPT_DIR/as-runtime" podman --runtime ${OCI_RUNTIME_PATH_FOR_BOOTSTRAP} exec "$container" "$@" ;;
  *)
    echo "project-exec: refused: the runtime uid mode is invalid" >&2
    exit 1 ;;
esac
EOF_COCALC_PROJECT_EXEC
sudo chmod +x "$BOOTSTRAP_ROOT/bin/project-exec"
sudo chown "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$BOOTSTRAP_ROOT/bin/project-exec"
cat <<'EOF_COCALC_README' > "$BOOTSTRAP_ROOT/README.md"
CoCalc Project Host (Direct) Layout
===================================

This directory is managed by CoCalc. It contains helper scripts for this host.
The most important paths:

/var/lib/cocalc-host-bootstrap/bootstrap/ (root only; use sudo)
  bootstrap.py       - host bootstrap and reconcile
  bootstrap.log      - its log

bin/
  ctl                     - start/stop/status helper (runs as runtime user)
  logs [lines]            - tail project-host log (runs as runtime user)
  acp-status              - show ACP worker pid/log/container state
  acp-logs [lines]        - tail ACP worker log
  as-runtime <cmd>        - run a command as the runtime user with podman env
  podman ...              - rootless podman helper for operator debugging
  project-exec <id> ...   - podman exec helper for a project container
  logs-cf                 - tail cloudflared logs (if enabled; runtime user)
  ctl-cf                  - cloudflared {start|stop|restart|status} (runtime user)
  fetch-project-bundle.sh - refresh project bundle from software endpoint
  fetch-project-host.sh   - refresh project-host bundle from software endpoint
  fetch-tools.sh          - refresh tools bundle from software endpoint
  deprovision.sh          - full teardown (use --force)

Runtime scripts (owned by runtime user):
  /opt/cocalc/project-host/bin/*
  (wrappers in this directory exec those runtime scripts as runtime user)

Logs and status:
  - Project-host logs:  $HOME/cocalc-host/bin/logs
  - ACP worker status:  $HOME/cocalc-host/bin/acp-status
  - ACP worker logs:    $HOME/cocalc-host/bin/acp-logs
  - Connector logs:     journalctl --user -u cocalc-self-host-connector.service -f
  - Cloudflared logs:   $HOME/cocalc-host/bin/logs-cf

Podman debugging:
  $HOME/cocalc-host/bin/podman ps
  $HOME/cocalc-host/bin/project-exec <project-id> pwd
  $HOME/cocalc-host/bin/as-runtime bash -lc 'podman ps'

Deprovision:
  sudo $HOME/cocalc-host/bin/deprovision.sh --force

Notes:
  - /mnt/cocalc holds project data and snapshots.
  - /etc/cocalc/project-host.env contains runtime settings.
  - /etc/cocalc/project-host.local.env is for durable local overrides and is
    not overwritten by bootstrap.

ACP worker (Codex turn runner):
  - Project-host ACP turns run in a separate worker process.
  - The main project-host process is responsible for starting and supervising it.
  - Worker pid file: /mnt/cocalc/data/acp-worker.pid
  - Worker log: /mnt/cocalc/data/logs/acp-worker.log
  - Active turns usually create podman containers named codex-<project>-...
  - If the host looks healthy but the browser is stuck on "Codex is starting",
    also inspect the central hub/browser control plane.
EOF_COCALC_README
sudo chown "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$BOOTSTRAP_ROOT/README.md"
`;
}

export async function buildCloudInitStartupScript(
  row: ProjectHostRow,
  token: string,
  baseUrl: string,
  caCert?: string,
  opts?: {
    inlineBootstrapPayload?: boolean;
  },
): Promise<string> {
  let bootstrapBase = baseUrl;
  let tunnelScript = "";
  const machine: HostMachine = row.metadata?.machine ?? {};
  // Interpolated into the bootstrap script, so only a plain login name.
  const sshUser = hostSshUser(
    row.metadata?.runtime?.ssh_user ?? machine.metadata?.ssh_user,
  );
  const selfHostMode = machine?.metadata?.self_host_mode;
  const isSelfHostLocal =
    machine?.cloud === "self-host" &&
    (!selfHostMode || selfHostMode === "local");
  if (isSelfHostLocal) {
    const localConfig = getLaunchpadLocalConfig("local");
    const httpPort = localConfig.http_port ?? 9200;
    bootstrapBase = `http://127.0.0.1:${httpPort}`;
  }
  const bootstrapUrl = `${bootstrapBase}/project-host/bootstrap`;
  const statusUrl = `${bootstrapBase}/project-host/bootstrap/status`;
  const inlineBootstrapPayload = !!opts?.inlineBootstrapPayload;
  const bootstrapPayloadScript = inlineBootstrapPayload
    ? await buildBootstrapScriptWithStatus(row, token, bootstrapBase, caCert)
    : undefined;
  const sshKeys = await getHostSshPublicKeys();
  const sshKeysBlock = sshKeys.length
    ? `SSH_KEYS="$(cat <<'EOF_COCALC_SSH_KEYS'
${sshKeys.join("\n")}
EOF_COCALC_SSH_KEYS
)"
if [ -n "$SSH_KEYS" ]; then
  install -d -m 700 "$BOOTSTRAP_HOME/.ssh"
  AUTH_KEYS="$BOOTSTRAP_HOME/.ssh/authorized_keys"
  touch "$AUTH_KEYS"
  chmod 600 "$AUTH_KEYS"
  while IFS= read -r key; do
    [ -z "$key" ] && continue
    if ! grep -qxF "$key" "$AUTH_KEYS"; then
      echo "$key" >> "$AUTH_KEYS"
    fi
  done <<< "$SSH_KEYS"
  chown -R "$BOOTSTRAP_USER":"$BOOTSTRAP_USER" "$BOOTSTRAP_HOME/.ssh"
fi
`
    : "";
  const caCertBlock = bootstrapCaCertBlock(caCert, false);
  return `#!/bin/bash
set -euo pipefail
BOOTSTRAP_TOKEN="${token}"
BOOTSTRAP_URL="${bootstrapUrl}"
STATUS_URL="${statusUrl}"
BOOTSTRAP_USER="\${SUDO_USER:-}"
PREFERRED_BOOTSTRAP_USER="${sshUser !== "root" ? sshUser : ""}"
if [ -z "$BOOTSTRAP_USER" ]; then
  BOOTSTRAP_USER="$(id -un 2>/dev/null || true)"
fi
if [ -z "$BOOTSTRAP_USER" ]; then
  BOOTSTRAP_USER="root"
fi
if [ -n "$PREFERRED_BOOTSTRAP_USER" ] && [ "$BOOTSTRAP_USER" = "root" ]; then
  BOOTSTRAP_USER="$PREFERRED_BOOTSTRAP_USER"
fi
BOOTSTRAP_HOME="$(getent passwd "\${BOOTSTRAP_USER:-}" | cut -d: -f6 || true)"
if [ -z "$BOOTSTRAP_HOME" ] && [ -n "$HOME" ]; then
  BOOTSTRAP_HOME="$HOME"
fi
if [ -z "$BOOTSTRAP_HOME" ]; then
  BOOTSTRAP_HOME="/root"
fi
${sshKeysBlock}
BOOTSTRAP_ROOT="$BOOTSTRAP_HOME/cocalc-host"
${bootstrapStateRootBlock()}
# A fresh name (created exclusively) in the root-only state dir, removed on exit
BOOTSTRAP_PAYLOAD="$(umask 077 && mktemp "$BOOTSTRAP_DIR/bootstrap.payload.XXXXXX")"
trap 'rm -f "$BOOTSTRAP_PAYLOAD"' EXIT
${
  inlineBootstrapPayload
    ? ""
    : `BOOTSTRAP_HOST="$(echo "$BOOTSTRAP_URL" | awk -F/ '{print $3}')"
if [[ "$BOOTSTRAP_HOST" == \\[*\\]* ]]; then
  BOOTSTRAP_HOST="\${BOOTSTRAP_HOST#\\[}"
  BOOTSTRAP_HOST="\${BOOTSTRAP_HOST%%\\]*}"
else
  BOOTSTRAP_HOST="\${BOOTSTRAP_HOST%%:*}"
fi`
}
${caCertBlock}

if ! command -v curl >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y curl
fi

${tunnelScript}
report_status() {
  local status="$1"
  local message="\${2:-}"
  local payload
  json_escape() {
    local s="\$1"
    s="\${s//\\\\/\\\\\\\\}"
    s="\${s//\"/\\\\\"}"
    s="\${s//$'\\n'/\\\\n}"
    s="\${s//$'\\r'/\\\\r}"
    s="\${s//$'\\t'/\\\\t}"
    printf '%s' "\$s"
  }
  if [ -n "$message" ]; then
    local esc
    esc="$(json_escape "$message")"
    printf -v payload '{"status":"%s","message":"%s"}' "$status" "$esc"
  else
    printf -v payload '{"status":"%s"}' "$status"
  fi
  curl -fsSL $CURL_CACERT_ARG -X POST -H "Authorization: Bearer $BOOTSTRAP_TOKEN" -H "Content-Type: application/json" \
    --data "$payload" \
    "$STATUS_URL" >/dev/null || true
}

bootstrap_log_tail() {
  if [ -f "$BOOTSTRAP_LOG" ]; then
    tail -n 80 "$BOOTSTRAP_LOG" 2>/dev/null | tr -d '\\r'
  fi
}

${
  inlineBootstrapPayload
    ? `cat <<'EOF_COCALC_INLINE_BOOTSTRAP_PAYLOAD' > "$BOOTSTRAP_PAYLOAD"
${bootstrapPayloadScript}
EOF_COCALC_INLINE_BOOTSTRAP_PAYLOAD
chmod 700 "$BOOTSTRAP_PAYLOAD"`
    : `download_bootstrap() {
  local attempts=8
  local delay=5
  local i=1
  while [ "$i" -le "$attempts" ]; do
    local http_code
    http_code="$(curl -sS $CURL_CACERT_ARG -w "%{http_code}" -o "$BOOTSTRAP_PAYLOAD" -H "Authorization: Bearer $BOOTSTRAP_TOKEN" "$BOOTSTRAP_URL" || true)"
    if [ "$http_code" = "200" ]; then
      return 0
    fi
    if [ "$http_code" = "401" ]; then
      echo "bootstrap: download failed (http $http_code)"
      return 1
    fi
    echo "bootstrap: download failed (http $http_code) attempt $i/$attempts; retrying in \${delay}s"
    sleep "$delay"
    if [ "$delay" -lt 60 ]; then
      delay=$((delay * 2))
    fi
    i=$((i + 1))
  done
  return 1
}

wait_for_dns() {
  if ! command -v getent >/dev/null 2>&1; then
    return 0
  fi
  local attempts=10
  local delay=3
  local i=1
  while [ "$i" -le "$attempts" ]; do
    if getent hosts "$BOOTSTRAP_HOST" >/dev/null 2>&1; then
      return 0
    fi
    echo "bootstrap: waiting for DNS for $BOOTSTRAP_HOST (attempt $i/$attempts)"
    sleep "$delay"
    if [ "$delay" -lt 30 ]; then
      delay=$((delay * 2))
    fi
    i=$((i + 1))
  done
  return 1
}

wait_for_dns || echo "bootstrap: DNS not ready; continuing"
if ! download_bootstrap; then
  report_status "error" "bootstrap download failed"
  exit 1
fi`
}
if ! require_bootstrap_state_dirs; then
  report_status "error" "bootstrap state directory is not root's"
  exit 1
fi
if ! bash "$BOOTSTRAP_PAYLOAD"; then
  tail_msg="$(bootstrap_log_tail)"
  if [ -n "$tail_msg" ]; then
    report_status "error" "bootstrap execution failed; tail: $tail_msg"
  else
    report_status "error" "bootstrap execution failed"
  fi
  exit 1
fi
`;
}

async function fetchJson(url: string, redirects = 3): Promise<any> {
  const target = new URL(url);
  const client = target.protocol === "http:" ? http : https;
  return await new Promise((resolve, reject) => {
    const req = client.request(
      {
        method: "GET",
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        headers: { Accept: "application/json" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", async () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (status >= 300 && status < 400 && res.headers.location) {
            if (redirects <= 0) {
              reject(new Error(`SEA manifest redirect limit exceeded: ${url}`));
              return;
            }
            try {
              resolve(await fetchJson(res.headers.location, redirects - 1));
            } catch (err) {
              reject(err);
            }
            return;
          }
          if (status < 200 || status >= 300) {
            reject(
              new Error(
                `SEA manifest fetch failed (${status}): ${body.slice(0, 200)}`,
              ),
            );
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(
              new Error(`SEA manifest parse failed: ${(err as Error).message}`),
            );
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function resolveSoftwareArtifact(
  seaUrl: string,
  expected?: { os?: SoftwareOs; arch?: SoftwareArch },
): Promise<{
  url: string;
  sha256?: string;
}> {
  if (!seaUrl) return { url: "" };
  if (!seaUrl.endsWith(".json")) return { url: seaUrl };
  const manifest = await fetchJson(seaUrl);
  const manifestOs = normalizeOs(manifest?.os);
  const manifestArch = normalizeArch(manifest?.arch);
  if (expected?.os && manifestOs && manifestOs !== expected.os) {
    throw new Error(
      `SEA manifest OS mismatch: expected ${expected.os}, got ${manifestOs}`,
    );
  }
  if (expected?.arch && manifestArch && manifestArch !== expected.arch) {
    throw new Error(
      `SEA manifest arch mismatch: expected ${expected.arch}, got ${manifestArch}`,
    );
  }
  const url = typeof manifest?.url === "string" ? manifest.url : "";
  const sha256 =
    typeof manifest?.sha256 === "string" ? manifest.sha256 : undefined;
  if (!url) {
    throw new Error("SEA manifest missing url");
  }
  return { url, sha256 };
}

export async function handleBootstrap(row: ProjectHostRow) {
  logger.debug("handleBootstrap", { host_id: row.id });
  logger.info("handleBootstrap: skipped (cloud-init only)", {
    host_id: row.id,
  });
  return;
}
