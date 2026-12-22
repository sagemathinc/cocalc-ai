#!/usr/bin/env node

import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import {
  mkdir as mkdirLocal,
  readFile as readFileLocal,
  writeFile as writeFileLocal,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { URL } from "node:url";
import { Command } from "commander";

import pkg from "../../package.json";
import {
  apiTransportMode,
  selectProjectApiRelayTransport,
} from "../core/api-relay";

import {
  connect as connectConat,
  type Client as ConatClient,
} from "@cocalc/conat/core/client";
import { inboxPrefix } from "@cocalc/conat/names";
import callHub from "@cocalc/conat/hub/call-hub";
import { PROJECT_HOST_HTTP_AUTH_QUERY_PARAM } from "@cocalc/conat/auth/project-host-http";
import type { ProjectHostApiKeyBinding } from "@cocalc/conat/auth/project-host-token";
import { apiKeyViewerFsSubject } from "@cocalc/conat/auth/project-host-api-key-subject";
import { resolveApiKeyFileGlobals } from "./core/api-key-file";
import {
  assertMonitoringListOptions,
  listHostsWithMonitoringKey,
} from "./core/host-monitoring-key";
import { resolveCookieFileGlobals } from "./core/cookie-file";
import { displayNameFromAccount } from "@cocalc/util/accounts/display-name";
import type { HubApi } from "@cocalc/conat/hub/api";
import type { HostConnectionInfo } from "@cocalc/conat/hub/api/hosts";
import type {
  LroScopeType,
  LroSummary as HubLroSummary,
} from "@cocalc/conat/hub/api/lro";
import type { ProjectCollabInviteRow } from "@cocalc/conat/hub/api/projects";
import {
  fsClient,
  fsSubject,
  type FilesystemClient,
} from "@cocalc/conat/files/fs";
import { projectApiClient, type ProjectApi } from "@cocalc/conat/project/api";
import { isProjectViewerRole } from "@cocalc/util/project-access";
import type { UserSearchResult } from "@cocalc/util/db-schema/accounts";
import { createBrowserSessionClient } from "@cocalc/conat/service/browser-session";
import { FALLBACK_ACCOUNT_UUID, isValidUUID } from "@cocalc/util/misc";
import {
  applyAuthProfile,
  authConfigPath,
  loadAuthConfig,
  sanitizeProfileName,
  saveAuthConfig,
  selectedProfileName,
  type AuthProfile,
  type GlobalAuthOptions,
} from "../core/auth-config";
import { clearAuthGrants } from "../core/auth-grants";
import { resolveAgentTokenFromEnv } from "../core/agent-token";
import {
  defaultApiBaseUrl,
  loadLiteConnectionInfo,
} from "../core/default-api-url";
import type { LiteConnectionInfo } from "../core/default-api-url";
import {
  buildCookieHeader,
  cookieNameFor,
  normalizeSecretValue,
  resolveProjectScopedAuth,
} from "../core/auth-cookies";
import {
  durationToMs,
  extractCookie,
  isRedirect,
  normalizeUrl,
  parseSshServer,
} from "../core/utils";
import {
  createHubApiForContext as createTypedHubApiForContext,
  hubCallByName as hubCallByNameCore,
  withTimeout,
} from "./core/context";
import { resolveCurrentProjectConatClient as resolveCurrentProjectConatClientCore } from "./core/current-project-client";
import {
  callHubWithApiKey,
  getProjectHostAccessWithApiKey,
  reconnectApiKeyProjectHostAfterLease,
} from "./core/api-key-hub";
import {
  apiKeyForProject,
  defaultApiKey,
  managedConnectorCredentialFromEnv,
  type ManagedConnectorCredential,
} from "./core/managed-connector-auth";
import {
  effectiveDaemonGlobals,
  prepareDaemonAuthGlobals,
  shouldUseFileOpsDaemon,
} from "./core/daemon-globals";
import { resolveConatAddress } from "./core/conat-address";
import { openProjectOnlyContextConnection } from "./core/project-only-context";
import type { CommandContextOptions } from "./core/project-only-context";
import {
  listHosts as listHostsCore,
  normalizeUserSearchName as normalizeUserSearchNameCore,
  queryProjects as queryProjectsCore,
  resolveAccountByIdentifier as resolveAccountByIdentifierCore,
  resolveHost as resolveHostCore,
  resolveHostForDisplay as resolveHostForDisplayCore,
  resolveHostTarget as resolveHostTargetCore,
  resolveProject as resolveProjectCore,
  resolveProjectHostProxyBase,
  type ResolveHostOptions,
  type ResolvedHostTarget,
  resolveProjectFromArgOrContext as resolveProjectFromArgOrContextCore,
  projectState as projectStateCore,
} from "./core/project-resolve";
import { createProjectFileOps } from "./core/project-file";
import { createProjectCodexOps } from "./core/project-codex";
import { createProjectChatOps } from "./core/project-chat";
import { readChatSendAccountSettings } from "./core/project-chat-send";
import { createProjectJupyterOps } from "./core/project-jupyter";
import { createProjectSyncOps as createProjectSyncOps } from "./core/project-sync";
import { createProjectTasksOps } from "./core/project-tasks";
import {
  commandExists,
  ensureCloudflaredBinary,
  isLikelySshAuthFailure,
  resolveCloudflaredBinary,
  runCommand,
  runSsh,
  runSshCheck,
} from "./core/system-command";
import {
  asObject,
  emitError as emitErrorCore,
  emitSuccess,
  printArrayTable,
} from "./core/cli-output";
import {
  type AgentGrantApprovalDetails,
  isAgentGrantRequiredError,
  waitForAgentGrantApproval,
} from "./core/agent-grant-approval";
import {
  canOfferInteractiveAuthLogin,
  canOfferInteractiveFreshAuth,
  canOfferInteractiveProjectAccountBootstrap,
  interactiveAuthLoginArgs,
  interactiveAuthLoginEntrypoint,
  isCoCalcProjectEnvironment,
  isMissingCookieAuthError,
} from "./core/interactive-auth-login";
import {
  isManagedCodexAgentContext,
  requestManagedCodexFreshAuth,
} from "./core/codex-fresh-auth";
import {
  HOST_CREATE_DISK_TYPES,
  HOST_CREATE_STORAGE_MODES,
  createHostHelpers,
  inferRegionFromZone,
  normalizeHostProviderValue,
  parseHostMachineJson,
  parseHostSoftwareArtifactsOption,
  parseHostSoftwareChannelsOption,
  parseOptionalPositiveInteger,
  summarizeHostCatalogEntries,
} from "./core/host-helpers";
import {
  daemonLogPath,
  daemonPidPath,
  daemonRequestId,
  daemonSocketPath,
  isDaemonTransportError,
  pingDaemon,
  readDaemonPid,
  sendDaemonRequest,
  startDaemonProcess,
} from "./core/daemon-transport";
import { createDaemonServerOps } from "./core/daemon-server";
import {
  PRODUCT_SPECS,
  runProductCommand,
  type ProductCommand,
} from "./core/product-shortcuts";
import {
  waitForLro as waitForLroCore,
  waitForProjectPlacement as waitForProjectPlacementCore,
  waitForWorkspaceNotRunning as waitForWorkspaceNotRunningCore,
} from "./core/lro";
import { registerOpCommand, type OpCommandDeps } from "./commands/op";
import {
  registerRootfsCommand,
  type RootfsCommandDeps,
} from "./commands/rootfs";
import {
  registerRocketCommand,
  type RocketCommandDeps,
} from "./commands/rocket";
import {
  registerSoftwareCommand,
  type SoftwareCommandDeps,
} from "./commands/software";
import { registerHostCommand, type HostCommandDeps } from "./commands/host";
import { registerVmCommand, type VmCommandDeps } from "./commands/vm";
import { registerComputeFundingCommand } from "./commands/compute-funding";
import { registerUpdateCommand } from "./commands/update";
import {
  registerProjectCommand,
  type ProjectCommandDeps,
} from "./commands/project";
import { registerAgentCommand } from "./commands/agent";
import { registerSensorCommand } from "./commands/sensor";
import { registerComputerCommand } from "./commands/computer";
import { registerShareCommand, type ShareCommandDeps } from "./commands/share";
import { registerAuthCommand, type AuthCommandDeps } from "./commands/auth";
import { registerUrlCommand } from "./commands/personal-urls";
import {
  registerDaemonCommand,
  type DaemonCommandDeps,
} from "./commands/daemon";
import { registerAdminCommand, type AdminCommandDeps } from "./commands/admin";
import {
  registerAccountCommand,
  type AccountCommandDeps,
} from "./commands/account";
import {
  registerMembershipCommand,
  type MembershipCommandDeps,
} from "./commands/membership";
import { registerBayCommand, type BayCommandDeps } from "./commands/bay";
import {
  registerLegacyMigrationCommand,
  type LegacyMigrationCommandDeps,
} from "./commands/legacy-migration";
import {
  registerNotificationsCommand,
  type NotificationsCommandDeps,
} from "./commands/notifications";
import { registerLoadCommand, type LoadCommandDeps } from "./commands/load";
import { registerDevCommand, type DevCommandDeps } from "./commands/dev";
import {
  registerMigrateCommand,
  type MigrateCommandDeps,
} from "./commands/migrate";
import {
  registerExportCommand,
  type ExportCommandDeps,
} from "./commands/export";
import {
  registerImportCommand,
  type ImportCommandDeps,
} from "./commands/import";
import { registerTasksCommand, type TasksCommandDeps } from "./commands/tasks";
import { registerExecCommand, type ExecCommandDeps } from "./commands/exec";
import {
  registerWorkspacesCommand,
  type WorkspacesCommandDeps,
} from "./commands/workspaces";
import { registerCodexCommand, type CodexCommandDeps } from "./commands/codex";
import { createExportApi } from "../api/export";
import { createImportApi } from "../api/import";
import { createTasksApi } from "../api/tasks";
import { createLiveTextBinder } from "../api/text";
import { createLiveTimeTravelBinder } from "../api/timetravel";
import { createWorkspacesApi } from "../api/workspaces";
import { openCurrentProjectConnection } from "../api/current-project";
import {
  registerBrowserCommand,
  testingBrowserProfileName,
  type BrowserCommandDeps,
} from "./commands/browser";
import {
  registerCloudflareCommand,
  type CloudflareCommandDeps,
} from "./commands/cloudflare";
import { registerDocsCommand, type DocsCommandDeps } from "./commands/docs";
import {
  registerPersistCommand,
  type PersistCommandDeps,
} from "./commands/persist";
import type { FreshAuthDuration } from "@cocalc/util/auth/fresh-auth-duration";

const cliVerboseFlag = process.argv.includes("--verbose");
const cliDebugEnabled =
  cliVerboseFlag ||
  process.env.COCALC_CLI_DEBUG === "1" ||
  process.env.COCALC_CLI_DEBUG === "true";
const requireCjs = createRequire(__filename);

// conat/core/client may emit this warning via console.log on auth failures.
// Keep it off stdout so table/json output remains parseable.
const origLog = console.log.bind(console);
console.log = (...args: any[]) => {
  const first = args[0];
  if (
    typeof first === "string" &&
    first.startsWith("WARNING: inbox not available --")
  ) {
    if (cliDebugEnabled) {
      console.error(...args);
    }
    return;
  }
  origLog(...args);
};

type GlobalOptions = GlobalAuthOptions & {
  managedConnector?: ManagedConnectorCredential;
  authProjectId?: string;
  apiKeyFile?: string;
  cookieFile?: string;
  json?: boolean;
  output?: "table" | "json" | "yaml";
  quiet?: boolean;
  verbose?: boolean;
  daemon?: boolean;
  noDaemon?: boolean;
  timeout?: string;
  rpcTimeout?: string;
  pollMs?: string;
};

type RemoteConnection = {
  client: ConatClient;
  user?: Record<string, unknown> | null;
};

type CommandContext = {
  globals: GlobalOptions;
  accountId: string;
  timeoutMs: number;
  rpcTimeoutMs: number;
  pollMs: number;
  apiBaseUrl: string;
  apiKey?: string;
  managedConnector?: ManagedConnectorCredential;
  remote: RemoteConnection;
  currentProjectId?: string;
  currentProjectClient?: ConatClient;
  connectHub?: () => Promise<void>;
  hub: HubApi;
  routedProjectHostClients: Record<string, RoutedProjectHostClientState>;
  projectCache: Map<string, { expiresAt: number; project: ProjectRow }>;
  hostConnectionCache: Map<
    string,
    { expiresAt: number; connection: HostConnectionInfo }
  >;
};

type RoutedProjectHostClientState = {
  host_id: string;
  address: string;
  client?: ConatClient;
  token?: string;
  expiresAt?: number;
  tokenSource?: "memory" | "hub";
  tokenInFlight?: Promise<string>;
  apiKeyBinding?: ProjectHostApiKeyBinding;
};

type ProjectRow = {
  project_id: string;
  title: string;
  host_id: string | null;
  state?: { state?: string } | null;
  last_edited?: string | Date | null;
  deleted?: string | Date | boolean | null;
  users?: Record<string, any> | null;
  users_summary?: Record<string, any> | null;
};

type HostRow = {
  id: string;
  name: string;
  status?: string | null;
  region?: string | null;
  size?: string | null;
  gpu?: boolean;
  scope?: string | null;
  last_seen?: string | null;
  public_ip?: string | null;
  machine?: Record<string, any> | null;
  version?: string | null;
  project_bundle_version?: string | null;
  tools_version?: string | null;
  last_error?: string | null;
  last_action_error?: string | null;
  last_action_status?: string | null;
};

type LroStatus = {
  op_id: string;
  status: string;
  error?: string | null;
  timedOut?: boolean;
};

const TERMINAL_LRO_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "expired",
]);
const LRO_SCOPE_TYPES: LroScopeType[] = ["project", "account", "host", "hub"];
const MAX_TRANSPORT_TIMEOUT_MS = 30_000;
const WORKSPACE_CONTEXT_FILENAME = ".cocalc-project";
const PROJECT_HOST_TOKEN_TTL_LEEWAY_MS = 60_000;
const WORKSPACE_CACHE_TTL_MS = 15_000;
const HOST_CONNECTION_CACHE_TTL_MS = 15_000;

function cliDebug(...args: unknown[]): void {
  if (!cliDebugEnabled) return;
  console.error("[cocalc:cli]", ...args);
}

function parseLroScopeType(value: string): LroScopeType {
  const normalized = value.trim().toLowerCase();
  if (LRO_SCOPE_TYPES.includes(normalized as LroScopeType)) {
    return normalized as LroScopeType;
  }
  throw new Error(
    `invalid --scope-type '${value}'; expected one of: ${LRO_SCOPE_TYPES.join(", ")}`,
  );
}

type ProjectContextRecord = {
  workspace_id?: string;
  project_id?: string;
  title?: string;
  set_at?: string;
};

function projectContextPath(cwd = process.cwd()): string {
  return join(cwd, WORKSPACE_CONTEXT_FILENAME);
}

function saveProjectContext(
  context: ProjectContextRecord,
  cwd = process.cwd(),
): void {
  const project_id =
    `${context.project_id ?? context.workspace_id ?? ""}`.trim();
  if (!isValidUUID(project_id)) {
    throw new Error("project context requires a valid project_id UUID");
  }
  writeFileSync(
    projectContextPath(cwd),
    `${JSON.stringify({ project_id, title: context.title, set_at: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
}

function readProjectContext(
  cwd = process.cwd(),
): ProjectContextRecord | undefined {
  const path = projectContextPath(cwd);
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return undefined;

  if (isValidUUID(raw)) {
    return { workspace_id: raw, project_id: raw };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `invalid project context file at ${path}: ${
        err instanceof Error ? err.message : `${err}`
      }`,
    );
  }
  const project_id =
    typeof parsed?.project_id === "string"
      ? parsed.project_id
      : typeof parsed?.workspace_id === "string"
        ? parsed.workspace_id
        : undefined;
  if (typeof project_id !== "string" || !isValidUUID(project_id)) {
    throw new Error(
      `invalid project context file at ${path}: expected JSON with project_id UUID`,
    );
  }
  return {
    workspace_id: project_id,
    project_id,
    title: typeof parsed?.title === "string" ? parsed.title : undefined,
    set_at: typeof parsed?.set_at === "string" ? parsed.set_at : undefined,
  };
}

function clearWorkspaceContext(cwd = process.cwd()): boolean {
  const path = projectContextPath(cwd);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

function daemonContextKey(globals: GlobalOptions): string {
  return JSON.stringify({
    profile: globals.profile ?? null,
    api: globals.api ?? null,
    account_id: getExplicitAccountId(globals) ?? null,
    api_key: globals.apiKey ?? null,
    api_key_file: globals.apiKeyFile ?? null,
    managed_connector: globals.managedConnector ?? null,
    auth_project_id: globals.authProjectId ?? null,
    direct_auth_site: globals.directAuthSite ?? null,
    cookie: globals.cookie ?? null,
    bearer: globals.bearer ?? null,
    hub_password: globals.hubPassword ?? null,
  });
}

function defaultAccountApiBaseUrl(): string {
  const siteUrl = `${process.env.COCALC_SITE_URL ?? ""}`.trim();
  return siteUrl ? normalizeUrl(siteUrl) : defaultApiBaseUrl();
}

function defaultConatAddress(
  apiBaseUrl: string,
  preferApiTransport = false,
): string {
  return resolveConatAddress({
    apiBaseUrl,
    conatServer: process.env.CONAT_SERVER,
    devEnvMode: process.env.COCALC_DEV_ENV_MODE,
    preferApiTransport:
      preferApiTransport ||
      process.env.COCALC_API_RELAY === "1" ||
      apiTransportMode() !== "auto",
    // Agent-mode CLI commands first need an account/hub context. Project-host
    // connections are opened later only for project-scoped services.
    preferHubForAgentMode: shouldPreferHubConatAddressForAgentMode(),
  });
}

function shouldPreferHubConatAddressForAgentMode(): boolean {
  if (!isCliAgentModeEnabled()) {
    return false;
  }
  const apiUrl =
    `${process.env.COCALC_API_URL ?? process.env.BASE_URL ?? ""}`.trim();
  if (!apiUrl) {
    return false;
  }
  return !!resolveAgentTokenFromEnv();
}

function asUtf8(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return String(value);
}

function normalizeBoolean(value: unknown): boolean {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (!v || v === "0" || v === "false" || v === "no" || v === "off") {
      return false;
    }
    if (v === "1" || v === "true" || v === "yes" || v === "on") {
      return true;
    }
  }
  return Boolean(value);
}

function normalizeProcessExitCode(
  raw: unknown,
  stdout: string,
  stderr: string,
): number {
  const code = Number(raw);
  if (Number.isFinite(code)) {
    return code;
  }
  if (stdout.length > 0) return 0;
  if (stderr.length > 0) return 2;
  return 1;
}

function emitError(
  ctx: { globals?: GlobalOptions; apiBaseUrl?: string; accountId?: string },
  commandName: string,
  error: unknown,
): void {
  emitErrorCore(ctx, commandName, error, normalizeUrl);
}

function optionValueSource(
  command: any,
  optionName: string,
): string | undefined {
  let cur = command;
  while (cur && typeof cur === "object") {
    if (typeof cur.getOptionValueSource === "function") {
      const source = cur.getOptionValueSource(optionName);
      if (typeof source === "string" && source.length > 0) {
        return source;
      }
    }
    cur = cur.parent;
  }
  if (typeof program?.getOptionValueSource === "function") {
    const source = program.getOptionValueSource(optionName);
    if (typeof source === "string" && source.length > 0) {
      return source;
    }
  }
  return undefined;
}

function isCliAgentModeEnabled(): boolean {
  return (
    normalizeBoolean(process.env.COCALC_CLI_AGENT_MODE) ||
    normalizeBoolean(process.env.COCALC_AGENT_MODE)
  );
}

function applyAgentModeOutputDefaults(
  globals: GlobalOptions,
  command: unknown,
): GlobalOptions {
  if (!isCliAgentModeEnabled()) return globals;
  const cmd = command as any;
  const jsonSource = optionValueSource(cmd, "json");
  const outputSource = optionValueSource(cmd, "output");
  const quietSource = optionValueSource(cmd, "quiet");
  const explicitJson = jsonSource === "cli";
  const explicitOutput = outputSource === "cli";
  const explicitQuiet = quietSource === "cli";
  const outputIsDefault = outputSource == null || outputSource === "default";
  const quietIsDefault = quietSource == null || quietSource === "default";

  const next: GlobalOptions = { ...globals };
  if (!explicitJson && !explicitOutput && outputIsDefault) {
    next.output = "json";
  }
  const effectiveJson = next.json || next.output === "json";
  if (effectiveJson && !explicitQuiet && quietIsDefault) {
    next.quiet = true;
  }
  return next;
}

function globalsFrom(command: unknown): GlobalOptions {
  const cmd = command as any;
  if (cmd && typeof cmd === "object") {
    if (typeof cmd.optsWithGlobals === "function") {
      return applyAgentModeOutputDefaults(
        cmd.optsWithGlobals() as GlobalOptions,
        command,
      );
    }
    if (typeof cmd.opts === "function") {
      return applyAgentModeOutputDefaults(cmd.opts() as GlobalOptions, command);
    }
    if (cmd.parent && typeof cmd.parent.optsWithGlobals === "function") {
      return applyAgentModeOutputDefaults(
        cmd.parent.optsWithGlobals() as GlobalOptions,
        command,
      );
    }
    if (cmd.parent && typeof cmd.parent.opts === "function") {
      return applyAgentModeOutputDefaults(
        cmd.parent.opts() as GlobalOptions,
        command,
      );
    }
  }
  if (typeof program?.opts === "function") {
    return applyAgentModeOutputDefaults(
      program.opts() as GlobalOptions,
      command,
    );
  }
  return applyAgentModeOutputDefaults({}, command);
}

function getExplicitAccountId(globals: GlobalOptions): string | undefined {
  return globals.accountId ?? globals.account_id;
}

function hasHubPassword(globals: GlobalOptions): boolean {
  return !!normalizeSecretValue(
    globals.hubPassword ??
      (!globals.disableEnvAuthDefaults
        ? process.env.COCALC_HUB_PASSWORD
        : undefined),
  );
}

function maskSecret(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length <= 6) return "*".repeat(value.length);
  return `${value.slice(0, 3)}...${value.slice(-3)}`;
}

function normalizeOptionalSecret(
  value: string | undefined,
): string | undefined {
  const trimmed = `${value ?? ""}`.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of `${text ?? ""}`.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.replace(/^export\s+/, "");
    const idx = body.indexOf("=");
    if (idx <= 0) continue;
    out[body.slice(0, idx).trim()] = body.slice(idx + 1).trim();
  }
  return out;
}

function localHubUrl(bindHost: string | undefined, port: string | number) {
  const normalizedPort = Number(port);
  if (!Number.isFinite(normalizedPort) || normalizedPort <= 0) {
    return;
  }
  const host = `${bindHost ?? ""}`.trim() || "localhost";
  return `http://${host}:${normalizedPort}`;
}

function findLocalDevRepoRoot(currentPostgresDir: string): string | undefined {
  const candidates = [
    process.env.COCALC_REPO_ROOT,
    process.env.PWD,
    process.cwd(),
    join(__dirname, "..", "..", "..", ".."),
    join(currentPostgresDir, "..", "..", ".."),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const root = `${candidate ?? ""}`.trim();
    if (!root) continue;
    const normalized = resolve(root);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (
      existsSync(join(normalized, "packages", "server", "dist")) &&
      existsSync(join(normalized, "scripts", "dev", "hub-daemon.sh"))
    ) {
      return normalized;
    }
  }
  return undefined;
}

type LocalDevHubBay = {
  bay_id?: string;
  apiBaseUrl: string;
  postgresDir: string;
  hubPasswordPath: string;
};

function loadLocalDevHubBays({
  repoRoot,
  currentPostgresDir,
  currentHubPasswordPath,
  currentApiBaseUrl,
}: {
  repoRoot: string;
  currentPostgresDir: string;
  currentHubPasswordPath: string;
  currentApiBaseUrl: string;
}): LocalDevHubBay[] {
  const result: LocalDevHubBay[] = [
    {
      bay_id: process.env.COCALC_BAY_ID,
      apiBaseUrl: currentApiBaseUrl,
      postgresDir: currentPostgresDir,
      hubPasswordPath: currentHubPasswordPath,
    },
  ];
  const script = join(repoRoot, "scripts", "dev", "hub-daemon.sh");
  if (!existsSync(script)) {
    return result;
  }
  const env = spawnSync("bash", [script, "env"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
  });
  if (env.status !== 0 || !env.stdout) {
    return result;
  }
  const vars = parseEnvFile(env.stdout);
  const count = Number(vars.HUB_CLUSTER_BAY_COUNT ?? 0);
  if (!Number.isFinite(count) || count <= 0) {
    return result;
  }
  const primaryPostgresDir = join(repoRoot, "data", "app", "postgres");
  const seen = new Set(
    result.map((bay) => `${bay.postgresDir}|${bay.apiBaseUrl}`),
  );
  for (let i = 0; i < count; i += 1) {
    const prefix = `HUB_CLUSTER_BAY_${i}_`;
    const bay_id = `${vars[`${prefix}ID`] ?? ""}`.trim() || undefined;
    const apiBaseUrl = localHubUrl(
      vars[`${prefix}BIND_HOST`],
      vars[`${prefix}PORT`] ?? "",
    );
    if (!apiBaseUrl) continue;
    const dataDir = `${vars[`${prefix}DATA_DIR`] ?? ""}`.trim();
    const postgresDir = dataDir
      ? join(dataDir, "postgres")
      : primaryPostgresDir;
    const hubPasswordPath = dataDir
      ? join(postgresDir, "secrets", "conat-password")
      : join(primaryPostgresDir, "secrets", "conat-password");
    if (
      !existsSync(join(postgresDir, "local-postgres.env")) ||
      !existsSync(hubPasswordPath)
    ) {
      continue;
    }
    const key = `${postgresDir}|${apiBaseUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      bay_id,
      apiBaseUrl: normalizeUrl(apiBaseUrl),
      postgresDir,
      hubPasswordPath,
    });
  }
  return result;
}

function isLoopbackApiBaseUrl(apiBaseUrl: string): boolean {
  try {
    return isLoopbackHostName(new URL(apiBaseUrl).hostname);
  } catch {
    return false;
  }
}

async function maybeCreateLocalDevRememberMeCookie({
  globals,
  apiBaseUrl,
  requestedAccountId,
  freshAuthDuration,
}: {
  globals: GlobalOptions;
  apiBaseUrl: string;
  requestedAccountId: string;
  freshAuthDuration?: FreshAuthDuration;
}): Promise<
  | {
      value: string;
      session_hash: string;
      account_id?: string;
      apiBaseUrl?: string;
      bay_id?: string;
      fresh_auth_until?: Date | null;
      factor_level?: "totp" | null;
    }
  | undefined
> {
  if (process.env.NODE_ENV === "production") {
    return;
  }
  if (!isLoopbackApiBaseUrl(apiBaseUrl)) {
    return;
  }
  const hubPasswordRaw = `${
    globals.hubPassword ?? process.env.COCALC_HUB_PASSWORD ?? ""
  }`.trim();
  if (!hubPasswordRaw || !existsSync(hubPasswordRaw)) {
    return;
  }
  const secretsDir = join(hubPasswordRaw, "..");
  const currentPostgresDir = join(secretsDir, "..");
  const repoRoot = findLocalDevRepoRoot(currentPostgresDir);
  if (!repoRoot) {
    return;
  }
  const rememberMeModule = join(
    repoRoot,
    "packages",
    "server",
    "dist",
    "auth",
    "remember-me.js",
  );
  const authSessionsModule = join(
    repoRoot,
    "packages",
    "server",
    "dist",
    "auth",
    "auth-sessions.js",
  );
  if (!existsSync(rememberMeModule)) {
    return;
  }

  async function tryBay(bay: LocalDevHubBay): Promise<
    | {
        value: string;
        session_hash: string;
        account_id: string;
        apiBaseUrl: string;
        bay_id?: string;
        fresh_auth_until?: Date | null;
        factor_level?: "totp" | null;
      }
    | undefined
  > {
    const localPostgresEnv = join(bay.postgresDir, "local-postgres.env");
    if (!existsSync(localPostgresEnv)) {
      return;
    }
    const vars = parseEnvFile(readFileSync(localPostgresEnv, "utf8"));
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...vars,
      COCALC_HUB_PASSWORD: bay.hubPasswordPath,
      COCALC_PRODUCT: "launchpad",
      COCALC_BAY_ID: bay.bay_id ?? "",
      COCALC_DEV_AUTH_ACCOUNT_ID: requestedAccountId,
      COCALC_DEV_AUTH_TTL_S: `${Math.floor(
        LOCAL_DEV_SIGN_IN_COOKIE_MAX_AGE_MS / 1000,
      )}`,
      COCALC_DEV_AUTH_REMEMBER_ME_MODULE: rememberMeModule,
      COCALC_DEV_AUTH_SESSIONS_MODULE: authSessionsModule,
      COCALC_DEV_AUTH_FRESH_DURATION: freshAuthDuration ?? "",
      COCALC_DEV_AUTH_BAY_ID: bay.bay_id ?? "",
      DEBUG_CONSOLE: "no",
    };
    delete childEnv.BASE_PATH;
    delete childEnv.API_SERVER;
    delete childEnv.COCALC_PROJECT_ID;
    const marker = "__COCALC_DEV_AUTH_RESULT__";
    const script = `
const marker = ${JSON.stringify(marker)};
async function main() {
  try {
    const rememberMe = require(process.env.COCALC_DEV_AUTH_REMEMBER_ME_MODULE);
    if (typeof rememberMe.createRememberMeCookie !== "function") {
      throw new Error("createRememberMeCookie is not available");
    }
    const created = await rememberMe.createRememberMeCookie(
      process.env.COCALC_DEV_AUTH_ACCOUNT_ID,
      Number(process.env.COCALC_DEV_AUTH_TTL_S || 0),
    );
    const value = String((created && created.value) || "").trim();
    const session_hash = String((created && created.hash) || "").trim();
    if (!value) {
      console.log(marker + JSON.stringify({ ok: false, message: "empty remember me cookie" }));
      return;
    }
    const freshDuration = String(process.env.COCALC_DEV_AUTH_FRESH_DURATION || "").trim();
    const result = { ok: true, value, session_hash };
    if (freshDuration) {
      if (!session_hash) {
        console.log(marker + JSON.stringify({ ok: false, message: "remember me cookie hash is missing" }));
        return;
      }
      const sessionsPath = String(process.env.COCALC_DEV_AUTH_SESSIONS_MODULE || "");
      const authSessions = require(sessionsPath);
      if (
        typeof authSessions.ensureAuthSessionForRememberMeHash !== "function" ||
        typeof authSessions.setSessionFreshAuth !== "function"
      ) {
        console.log(marker + JSON.stringify({ ok: false, message: "auth session helpers are not available" }));
        return;
      }
      await authSessions.ensureAuthSessionForRememberMeHash({ session_hash });
      const fresh_auth_until = new Date(
        Date.now() +
          (typeof authSessions.resolveFreshAuthDurationMs === "function"
            ? authSessions.resolveFreshAuthDurationMs({
                duration: freshDuration,
                factor_level: "totp",
              })
            : 15 * 60_000),
      );
      await authSessions.setSessionFreshAuth({
        account_id: process.env.COCALC_DEV_AUTH_ACCOUNT_ID,
        session_hash,
        factor_level: "totp",
        fresh_auth_until,
        metadata_patch: {
          dev_cli_fresh_auth: true,
          dev_cli_fresh_auth_at: new Date().toISOString(),
          dev_cli_fresh_auth_bay_id: process.env.COCALC_DEV_AUTH_BAY_ID || null,
        },
      });
      result.fresh_auth_until = fresh_auth_until.toISOString();
      result.factor_level = "totp";
    }
    console.log(marker + JSON.stringify(result));
  } catch (err) {
    console.log(marker + JSON.stringify({
      ok: false,
      message: String((err && err.message) || err),
      stack: String((err && err.stack) || ""),
    }));
  }
}
main().finally(() => process.exit(0));
`;
    const child = spawnSync(process.execPath, ["-e", script], {
      cwd: repoRoot,
      encoding: "utf8",
      env: childEnv,
      maxBuffer: 16 * 1024 * 1024,
    });
    const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
    const line = output
      .split(/\r?\n/)
      .reverse()
      .find((value) => value.startsWith(marker));
    if (!line) {
      throw new Error(
        `failed to create local dev remember me cookie in ${bay.bay_id ?? bay.apiBaseUrl}: ${
          child.error?.message ?? child.stderr ?? child.stdout ?? "no result"
        }`,
      );
    }
    const parsed = JSON.parse(line.slice(marker.length)) as {
      ok?: boolean;
      value?: string;
      session_hash?: string;
      fresh_auth_until?: string;
      factor_level?: "totp";
      message?: string;
      stack?: string;
    };
    if (!parsed.ok) {
      if (`${parsed.message ?? ""}`.toLowerCase().includes("not found")) {
        return;
      }
      throw new Error(
        `failed to create local dev remember me cookie in ${bay.bay_id ?? bay.apiBaseUrl}: ${
          parsed.message ?? "unknown error"
        }`,
      );
    }
    const value = `${parsed.value ?? ""}`.trim();
    if (!value) return;
    const session_hash = `${parsed.session_hash ?? ""}`.trim();
    if (!session_hash && freshAuthDuration) {
      return;
    }
    const fresh_auth_until = parsed.fresh_auth_until
      ? new Date(parsed.fresh_auth_until)
      : null;
    if (parsed.fresh_auth_until && Number.isNaN(fresh_auth_until?.getTime())) {
      return;
    }
    if (freshAuthDuration && !fresh_auth_until) {
      return;
    }
    if (fresh_auth_until) {
      return {
        value,
        session_hash,
        account_id: requestedAccountId,
        apiBaseUrl: bay.apiBaseUrl,
        bay_id: bay.bay_id,
        fresh_auth_until,
        factor_level: parsed.factor_level ?? "totp",
      };
    }
    return {
      value,
      session_hash,
      account_id: requestedAccountId,
      apiBaseUrl: bay.apiBaseUrl,
      bay_id: bay.bay_id,
    };
  }

  const bays = loadLocalDevHubBays({
    repoRoot,
    currentPostgresDir,
    currentHubPasswordPath: hubPasswordRaw,
    currentApiBaseUrl: apiBaseUrl,
  });
  for (const bay of bays) {
    const cookie = await tryBay(bay);
    if (cookie) {
      return cookie;
    }
  }
  return;
}

const LOCAL_DEV_SIGN_IN_COOKIE_MAX_AGE_MS = 12 * 3600 * 1000;

function isLoopbackHostName(hostname: string): boolean {
  const host = `${hostname ?? ""}`.trim().toLowerCase();
  if (!host) return false;
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

function matchesLiteConnection({
  apiBaseUrl,
  info,
}: {
  apiBaseUrl: string;
  info: LiteConnectionInfo;
}): boolean {
  if (typeof info.url === "string" && info.url.trim()) {
    try {
      return normalizeUrl(info.url) === apiBaseUrl;
    } catch {
      // ignore malformed url in connection-info
    }
  }
  try {
    const base = new URL(apiBaseUrl);
    const hostOk =
      typeof info.host === "string" &&
      info.host.trim().toLowerCase() === base.hostname.toLowerCase();
    const protocolOk =
      typeof info.protocol === "string"
        ? info.protocol.trim().toLowerCase().replace(/:$/, "") ===
          base.protocol.replace(/:$/, "").toLowerCase()
        : true;
    const port = Number(info.port ?? NaN);
    const basePort = Number(
      base.port || (base.protocol === "https:" ? 443 : 80),
    );
    const portOk = Number.isFinite(port) ? port === basePort : true;
    return hostOk && protocolOk && portOk;
  } catch {
    return false;
  }
}

function maybeApplyLiteAgentAuth({
  globals,
  apiBaseUrl,
}: {
  globals: GlobalOptions;
  apiBaseUrl: string;
}): GlobalOptions {
  const hasExplicitAuth =
    !!normalizeOptionalSecret(globals.cookie) ||
    !!normalizeOptionalSecret(globals.bearer) ||
    !!normalizeOptionalSecret(globals.apiKey) ||
    !!normalizeSecretValue(globals.hubPassword) ||
    !!normalizeOptionalSecret(resolveAgentTokenFromEnv()) ||
    !!normalizeOptionalSecret(process.env.COCALC_API_KEY) ||
    !!normalizeSecretValue(process.env.COCALC_HUB_PASSWORD);
  if (hasExplicitAuth) return globals;

  let hostname = "";
  try {
    hostname = new URL(apiBaseUrl).hostname;
  } catch {
    return globals;
  }
  if (!isLoopbackHostName(hostname)) return globals;

  const info = loadLiteConnectionInfo();
  if (!info?.agent_token?.trim()) return globals;
  if (!matchesLiteConnection({ apiBaseUrl, info })) return globals;

  const next = {
    ...globals,
    bearer: info.agent_token.trim(),
  };
  const account_id = `${info.account_id ?? ""}`.trim();
  if (!getExplicitAccountId(next) && isValidUUID(account_id)) {
    next.accountId = account_id;
  }
  return next;
}

function profileFromGlobals(globals: GlobalOptions): Partial<AuthProfile> {
  const profile: Partial<AuthProfile> = {};
  if (globals.api?.trim()) {
    profile.api = normalizeUrl(globals.api);
  }
  const accountId = getExplicitAccountId(globals);
  if (accountId?.trim()) {
    if (!isValidUUID(accountId)) {
      throw new Error(`invalid --account-id '${accountId}'`);
    }
    profile.account_id = accountId;
  }
  const apiKey = normalizeOptionalSecret(globals.apiKey);
  if (apiKey) profile.api_key = apiKey;
  const cookie = normalizeOptionalSecret(globals.cookie);
  if (cookie) profile.cookie = cookie;
  const bearer = normalizeOptionalSecret(globals.bearer);
  if (bearer) profile.bearer = bearer;
  const hubPassword = normalizeSecretValue(globals.hubPassword);
  if (hubPassword) profile.hub_password = hubPassword;
  return profile;
}

async function runLocalCommand(
  command: unknown,
  commandName: string,
  fn: (globals: GlobalOptions) => Promise<unknown>,
): Promise<void> {
  const globals = globalsFrom(command);
  try {
    const data = await fn(globals);
    emitSuccess({ globals }, commandName, data);
  } catch (error) {
    emitError({ globals }, commandName, error);
    process.exitCode = 1;
  }
}

async function connectRemote({
  globals,
  apiBaseUrl,
  timeoutMs,
  preferApiTransport,
}: {
  globals: GlobalOptions;
  apiBaseUrl: string;
  timeoutMs: number;
  preferApiTransport?: boolean;
}): Promise<RemoteConnection> {
  const signInTimeoutMs = Math.min(timeoutMs, MAX_TRANSPORT_TIMEOUT_MS);
  const conatAddress = defaultConatAddress(
    apiBaseUrl,
    preferApiTransport ??
      (globals.disableEnvAuthDefaults === true || !!globals.api?.trim()),
  );
  const relay = await selectProjectApiRelayTransport({
    apiBaseUrl: conatAddress,
    credentialSite:
      globals.directAuthSite ??
      (globals.disableEnvAuthDefaults ? apiBaseUrl : undefined),
  });
  const extraHeaders: Record<string, string> = { ...relay?.extraHeaders };
  const cookie = buildCookieHeader(apiBaseUrl, globals);
  if (cookie) {
    extraHeaders.Cookie = cookie;
  }
  const allowEnvAuthDefaults = !globals.disableEnvAuthDefaults;
  const hasDirectAuth =
    !!cookie ||
    !!normalizeOptionalSecret(globals.apiKey) ||
    !!normalizeSecretValue(globals.hubPassword) ||
    !!normalizeOptionalSecret(globals.bearer);
  const effectiveBearer =
    globals.bearer ??
    (allowEnvAuthDefaults ? resolveAgentTokenFromEnv() : undefined);
  const projectScopedAuth =
    !hasDirectAuth && !effectiveBearer && allowEnvAuthDefaults
      ? resolveProjectScopedAuth(process.env)
      : undefined;
  const agentProjectId =
    `${globals.authProjectId ?? globals.managedConnector?.sourceProjectId ?? (!globals.disableEnvAuthDefaults ? process.env.COCALC_PROJECT_ID : undefined) ?? ""}`.trim();
  const client = connectConat({
    address: relay?.address ?? conatAddress,
    noCache: true,
    ...(projectScopedAuth?.project_id
      ? {
          inboxPrefix: inboxPrefix({
            project_id: projectScopedAuth.project_id,
          }),
        }
      : undefined),
    ...(Object.keys(extraHeaders).length ? { extraHeaders } : undefined),
    ...(effectiveBearer?.trim() || projectScopedAuth
      ? {
          auth: async (cb) =>
            cb({
              ...(effectiveBearer?.trim()
                ? {
                    bearer: effectiveBearer.trim(),
                    ...(isValidUUID(agentProjectId)
                      ? { project_id: agentProjectId }
                      : {}),
                  }
                : projectScopedAuth
                  ? {
                      project_secret: projectScopedAuth.project_secret,
                      project_id: projectScopedAuth.project_id,
                    }
                  : {}),
            }),
        }
      : undefined),
  });
  // Ensure request/reply inbox subscriptions use the authenticated identity prefix
  // (_INBOX.account-..., _INBOX.project-..., etc.), which matches server policy.
  client.inboxPrefixHook = (info) => {
    const user = info?.user as
      | {
          account_id?: string;
          project_id?: string;
          hub_id?: string;
          host_id?: string;
          auth_api_key_reply_prefix?: string;
        }
      | undefined;
    if (!user) return undefined;
    return inboxPrefix({
      account_id: user.account_id,
      project_id: user.project_id,
      hub_id: user.hub_id,
      host_id: user.host_id,
      auth_api_key_reply_prefix: user.auth_api_key_reply_prefix,
    });
  };

  try {
    await withTimeout(
      client.waitUntilSignedIn({ timeout: signInTimeoutMs }),
      signInTimeoutMs,
      `timeout while waiting for conat sign-in (${signInTimeoutMs}ms)`,
    );
  } catch (err) {
    try {
      client.close();
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    client,
    user: (client.info as any)?.user,
  };
}

async function resolveDefaultAdminAccountId({
  remote,
  timeoutMs,
}: {
  remote: RemoteConnection;
  timeoutMs: number;
}): Promise<string | undefined> {
  const candidates = Array.from(
    new Set(
      [process.env.COCALC_ACCOUNT_ID, FALLBACK_ACCOUNT_UUID].filter(
        (x): x is string => typeof x === "string" && isValidUUID(x),
      ),
    ),
  );

  async function accountExists(account_id: string): Promise<boolean> {
    try {
      const result = (await callHub({
        client: remote.client,
        account_id,
        name: "db.userQuery",
        args: [
          {
            query: { accounts: [{ account_id: null }] },
            options: [{ limit: 1 }],
          },
        ],
        timeout: timeoutMs,
      })) as { accounts?: Array<{ account_id?: string }> };
      return (
        result?.accounts?.[0]?.account_id != null &&
        isValidUUID(result.accounts[0].account_id)
      );
    } catch {
      return false;
    }
  }

  async function isAdminAccount(account_id: string): Promise<boolean> {
    try {
      await callHub({
        client: remote.client,
        account_id,
        name: "system.userSearch",
        args: [{ query: "a", limit: 1, admin: true }],
        timeout: timeoutMs,
      });
      return true;
    } catch {
      return false;
    }
  }

  async function discoverAccounts(account_id: string): Promise<string[]> {
    const out = new Set<string>();
    const probes = ["a", "e", "i", "o", "u", "w", "s", "n", "t", "r", "1"];
    for (const query of probes) {
      try {
        const rows = (await callHub({
          client: remote.client,
          account_id,
          name: "system.userSearch",
          args: [{ query, limit: 25 }],
          timeout: timeoutMs,
        })) as Array<{ account_id?: string }>;
        for (const row of rows ?? []) {
          const id = row?.account_id;
          if (typeof id === "string" && isValidUUID(id)) {
            out.add(id);
          }
        }
      } catch {
        // ignore
      }
    }
    return Array.from(out);
  }

  const existingCandidates: string[] = [];
  for (const candidate of candidates) {
    if (await accountExists(candidate)) {
      existingCandidates.push(candidate);
      if (await isAdminAccount(candidate)) {
        return candidate;
      }
    }
  }

  for (const candidate of candidates) {
    for (const discovered of await discoverAccounts(candidate)) {
      if (existingCandidates.includes(discovered)) {
        continue;
      }
      if (await accountExists(discovered)) {
        existingCandidates.push(discovered);
        if (await isAdminAccount(discovered)) {
          return discovered;
        }
      }
    }
  }

  return existingCandidates[0] ?? candidates[0];
}

function resolveAccountIdFromRemote(
  remote: RemoteConnection,
): string | undefined {
  const value = remote.user?.account_id;
  if (typeof value === "string" && isValidUUID(value)) {
    return value;
  }
  return undefined;
}

async function maybeReconnectAsRequestedAccount({
  globals,
  remote,
}: {
  globals: GlobalOptions;
  remote: RemoteConnection;
}): Promise<
  | {
      globals: GlobalOptions;
      remote: RemoteConnection;
    }
  | undefined
> {
  const requestedAccountId =
    getExplicitAccountId(globals) ??
    (!globals.disableEnvAuthDefaults
      ? process.env.COCALC_ACCOUNT_ID
      : undefined);
  if (!isValidUUID(requestedAccountId)) {
    return;
  }
  const cleanRequestedAccountId = requestedAccountId as string;
  const signedInAccountId = resolveAccountIdFromRemote(remote);
  if (
    signedInAccountId === cleanRequestedAccountId &&
    (hasHubPassword(globals) ||
      `${remote.user?.auth_session_hash ?? ""}`.trim())
  ) {
    return;
  }
  if (!hasHubPassword(globals)) {
    return;
  }
  if (
    normalizeOptionalSecret(globals.cookie) ||
    normalizeOptionalSecret(globals.bearer) ||
    normalizeOptionalSecret(globals.apiKey) ||
    (!globals.disableEnvAuthDefaults &&
      (normalizeOptionalSecret(resolveAgentTokenFromEnv()) ||
        normalizeOptionalSecret(process.env.COCALC_API_KEY)))
  ) {
    return;
  }

  throw new Error(
    "requested-account hub-password impersonation was not accepted by the hub; rebuild/restart the dev hub or sign in with an account cookie",
  );
}

async function contextForGlobals(
  globals: GlobalOptions,
  options: CommandContextOptions = {},
): Promise<CommandContext> {
  const config = loadAuthConfig();
  // A cookie file replaces every other credential source, including the
  // selected profile, so resolve it before profiles are applied.
  globals = resolveCookieFileGlobals(globals);
  const applied = applyAuthProfile(globals, config);
  const preferApiTransport = applied.fromProfile || !!globals.api?.trim();
  let effectiveGlobals = resolveApiKeyFileGlobals(
    applied.globals as GlobalOptions,
  );

  const timeoutMs = durationToMs(effectiveGlobals.timeout, 600_000);
  const rpcTimeoutMs = Math.max(
    1_000,
    Math.min(
      timeoutMs,
      durationToMs(effectiveGlobals.rpcTimeout, MAX_TRANSPORT_TIMEOUT_MS),
    ),
  );
  const pollMs = durationToMs(effectiveGlobals.pollMs, 1_000);
  const apiBaseUrl = effectiveGlobals.api
    ? normalizeUrl(effectiveGlobals.api)
    : defaultApiBaseUrl();
  effectiveGlobals = maybeApplyLiteAgentAuth({
    globals: effectiveGlobals,
    apiBaseUrl,
  });
  const currentProject = await openProjectOnlyContextConnection({
    ...options,
    apiBaseUrl,
    timeoutMs: Math.min(timeoutMs, MAX_TRANSPORT_TIMEOUT_MS),
    agentMode: isCliAgentModeEnabled() || process.env.COCALC_API_RELAY === "1",
    explicitTransport: preferApiTransport,
    explicitAuth: !!(
      globals.cookie ||
      globals.bearer ||
      globals.apiKey ||
      globals.hubPassword ||
      globals.accountId
    ),
    disableEnvAuthDefaults: effectiveGlobals.disableEnvAuthDefaults,
  });
  let remote: RemoteConnection = currentProject
    ? {
        client: currentProject.client,
        user: { ...currentProject.client.info?.user },
      }
    : await connectRemote({
        globals: effectiveGlobals,
        apiBaseUrl,
        timeoutMs,
        preferApiTransport,
      });
  const bootstrapped = await maybeReconnectAsRequestedAccount({
    globals: effectiveGlobals,
    remote,
  });
  if (bootstrapped) {
    effectiveGlobals = bootstrapped.globals;
    remote = bootstrapped.remote;
  }

  let accountId =
    getExplicitAccountId(effectiveGlobals) ??
    resolveAccountIdFromRemote(remote) ??
    (!effectiveGlobals.disableEnvAuthDefaults
      ? process.env.COCALC_ACCOUNT_ID
      : undefined);

  const projectScopedProjectId = `${remote.user?.project_id ?? ""}`.trim();
  if (!accountId && isValidUUID(projectScopedProjectId)) {
    // Project-scoped auth is enough for commands that operate entirely inside
    // the current project, e.g. `cocalc project terminal list` from a project
    // terminal. Account-only commands will still fail later when the hub rejects
    // the project-scoped identity.
    accountId = FALLBACK_ACCOUNT_UUID;
  }

  if (!accountId && hasHubPassword(effectiveGlobals)) {
    accountId = await resolveDefaultAdminAccountId({ remote, timeoutMs });
  }

  if (!accountId || !isValidUUID(accountId)) {
    throw new Error(
      "unable to determine account_id; pass --account-id or authenticate with an account api key/cookie",
    );
  }

  const managedConnector =
    effectiveGlobals.managedConnector ??
    (!effectiveGlobals.disableEnvAuthDefaults
      ? managedConnectorCredentialFromEnv()
      : undefined);
  const ctx: CommandContext = {
    globals: effectiveGlobals,
    accountId,
    timeoutMs,
    rpcTimeoutMs,
    pollMs,
    apiBaseUrl,
    apiKey: defaultApiKey({
      explicitKey: normalizeOptionalSecret(effectiveGlobals.apiKey),
      envKey: !effectiveGlobals.disableEnvAuthDefaults
        ? normalizeOptionalSecret(process.env.COCALC_API_KEY)
        : undefined,
      managedConnector,
    }),
    managedConnector,
    remote,
    currentProjectId: currentProject?.projectId,
    currentProjectClient: currentProject?.client,
    hub: undefined as unknown as HubApi,
    routedProjectHostClients: {},
    projectCache: new Map(),
    hostConnectionCache: new Map(),
  };
  if (currentProject) {
    let pending: Promise<void> | undefined;
    ctx.connectHub = () => {
      if (!pending) {
        pending = (async () => {
          const hubRemote = await connectRemote({
            globals: effectiveGlobals,
            apiBaseUrl,
            timeoutMs,
            preferApiTransport: true,
          });
          ctx.remote = hubRemote;
          ctx.accountId =
            getExplicitAccountId(effectiveGlobals) ??
            resolveAccountIdFromRemote(hubRemote) ??
            ctx.accountId;
          ctx.connectHub = undefined;
        })();
      }
      return pending;
    };
  }
  ctx.hub = createHubApiForContext(ctx);
  return ctx;
}

function childCliArgs(args: string[]): string[] {
  const entrypoint = interactiveAuthLoginEntrypoint();
  return entrypoint ? [entrypoint, ...args] : args;
}

function runCliAuthChild(args: string[], env = process.env): void {
  const child = spawnSync(process.execPath, childCliArgs(args), {
    stdio: "inherit",
    env,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(
      `interactive CoCalc CLI authorization failed with exit code ${child.status ?? "unknown"}`,
    );
  }
}

async function createEphemeralProjectAccountContext(
  globals: GlobalOptions,
  siteUrl: string,
): Promise<CommandContext> {
  const dir = mkdtempSync(join(tmpdir(), "cocalc-cli-account-auth-"));
  chmodSync(dir, 0o700);
  const configPath = join(dir, "config.json");
  const profile = "ephemeral-project-session";
  const previousConfig = process.env.COCALC_CLI_CONFIG;
  process.env.COCALC_CLI_CONFIG = configPath;
  try {
    process.stderr.write(
      "This VM action needs temporary account approval; starting one short browser authorization.\n",
    );
    runCliAuthChild(
      [
        "--quiet",
        "--profile",
        profile,
        "--api",
        siteUrl,
        "--disable-env-auth-defaults",
        "auth",
        "bootstrap",
        "--short",
        "--no-set-current",
      ],
      { ...process.env, COCALC_CLI_CONFIG: configPath },
    );
    const ctx = await contextForGlobals({
      ...globals,
      api: siteUrl,
      profile,
      disableEnvAuthDefaults: true,
    });
    process.stderr.write(
      "Temporary account authorization approved. Continuing VM action...\n",
    );
    return ctx;
  } finally {
    if (previousConfig == null) {
      delete process.env.COCALC_CLI_CONFIG;
    } else {
      process.env.COCALC_CLI_CONFIG = previousConfig;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function resolveProjectAccountSiteUrl(
  ctx: CommandContext,
): Promise<string> {
  const fromEnv = `${process.env.COCALC_SITE_URL ?? ""}`.trim();
  if (fromEnv) return normalizeUrl(fromEnv);
  const project_id = `${ctx.remote.user?.project_id ?? ""}`.trim();
  const { url } = await ctx.hub.system.getPublicSiteUrl({
    ...(project_id ? { project_id } : {}),
  });
  return normalizeUrl(url);
}

function runInteractiveFreshAuth(
  globals: GlobalOptions,
  apiBaseUrl: string,
): void {
  const args = ["--quiet"];
  if (globals.profile) args.push("--profile", globals.profile);
  args.push("--api", apiBaseUrl, "auth", "elevate", "--short");
  process.stderr.write(
    `${process.env.COCALC_CLI_AGENT_MODE === "1" ? "This action needs fresh account approval; requesting it in CoCalc." : "This action needs fresh account approval; starting browser elevation."}\n`,
  );
  runCliAuthChild(args);
  process.stderr.write(
    "Fresh account authorization approved. Retrying action...\n",
  );
}

function closeCommandContext(ctx: CommandContext | undefined): void {
  if (!ctx) return;
  for (const host_id of Object.keys(ctx.routedProjectHostClients)) {
    closeRoutedProjectHostClient(ctx, host_id);
  }
  for (const client of new Set([ctx.remote.client, ctx.currentProjectClient])) {
    try {
      client?.close();
    } catch {
      // A failed close must not prevent closing the other transport.
    }
  }
}

function reportAgentGrantPending(
  globals: GlobalOptions,
  details: AgentGrantApprovalDetails,
): void {
  if (globals.json || globals.output === "json") {
    process.stderr.write(
      `${JSON.stringify({ event: "agent_grant_required", ...details })}\n`,
    );
    return;
  }
  process.stderr.write(
    `This VM action needs account approval${details.request_id ? ` (request ${details.request_id})` : ""}.\n` +
      `${details.approval_url ?? "Open this project's VMs page to approve it."}\n` +
      "Waiting for approval; this command will continue automatically.\n",
  );
}

async function withContext(
  command: unknown,
  commandName: string,
  fn: (ctx: CommandContext) => Promise<unknown>,
  options: CommandContextOptions = {},
): Promise<void> {
  let globals: GlobalOptions = {};
  let ctx: CommandContext | undefined;
  try {
    globals = globalsFrom(command);
    try {
      ctx = await contextForGlobals(globals, options);
    } catch (error) {
      if (
        canOfferInteractiveAuthLogin({
          error,
          globals,
        })
      ) {
        const apiDescription = globals.api ? ` for ${globals.api}` : "";
        process.stderr.write(
          `No interactive CoCalc CLI login is available${apiDescription}; starting browser login.\n`,
        );
        const login = spawnSync(
          process.execPath,
          interactiveAuthLoginArgs({
            globals,
            entrypoint: interactiveAuthLoginEntrypoint(),
          }),
          {
            stdio: "inherit",
            env: process.env,
          },
        );
        if (login.error) {
          throw login.error;
        }
        if (login.status !== 0) {
          throw new Error(
            `interactive CoCalc CLI login failed with exit code ${login.status ?? "unknown"}`,
          );
        }
        ctx = await contextForGlobals(globals, options);
      } else {
        if (isMissingCookieAuthError(error) && isCoCalcProjectEnvironment()) {
          process.stderr.write(
            "Automatic account login is disabled inside CoCalc projects because it would store a broad, long-lived account session in the collaborative project filesystem. Use the browser project-to-project SSH setup instead.\n",
          );
        }
        throw error;
      }
    }
    let data: unknown;
    try {
      data = await fn(ctx);
    } catch (error) {
      if (
        canOfferInteractiveProjectAccountBootstrap({
          error,
        })
      ) {
        const siteUrl = await resolveProjectAccountSiteUrl(ctx);
        closeCommandContext(ctx);
        ctx = await createEphemeralProjectAccountContext(globals, siteUrl);
        data = await fn(ctx);
      } else if (canOfferInteractiveFreshAuth({ error })) {
        if (isManagedCodexAgentContext(ctx)) {
          await requestManagedCodexFreshAuth({ ctx, commandName });
        } else {
          const apiBaseUrl = ctx.apiBaseUrl;
          closeCommandContext(ctx);
          ctx = undefined;
          runInteractiveFreshAuth(globals, apiBaseUrl);
          ctx = await contextForGlobals(globals, options);
        }
        data = await fn(ctx);
      } else if (isAgentGrantRequiredError(error)) {
        data = await waitForAgentGrantApproval({
          initialError: error,
          operation: () => fn(ctx!),
          onPending: (details) => reportAgentGrantPending(globals, details),
        });
      } else {
        throw error;
      }
    }
    emitSuccess(ctx, commandName, data);
  } catch (error) {
    emitError(
      { globals, apiBaseUrl: ctx?.apiBaseUrl, accountId: ctx?.accountId },
      commandName,
      error,
    );
    process.exitCode = 1;
  } finally {
    closeCommandContext(ctx);
  }
}

async function hubCallByName<T>(
  ctx: CommandContext,
  name: string,
  args: any[] = [],
  timeout?: number,
): Promise<T> {
  if (
    ctx.managedConnector &&
    [
      "system.getNames",
      "projects.createProject",
      "projects.listProjectSummaries",
      "notifications.list",
      "notifications.counts",
      "notifications.summary",
      "notifications.markRead",
      "notifications.save",
      "notifications.archive",
      "system.getMembershipUsage",
      "system.getAiSubscriptionStatus",
      "agent.curateAgentMemory",
    ].includes(name)
  ) {
    return await callHubWithApiKey<T>({
      apiBaseUrl: ctx.apiBaseUrl,
      apiKey: apiKeyForProject(ctx)!,
      name,
      args,
      timeoutMs: timeout ?? ctx.rpcTimeoutMs,
    });
  }
  await ctx.connectHub?.();
  return await hubCallByNameCore<T>({
    ctx,
    name,
    args,
    timeout,
    callHub: (opts) => callHub(opts),
    debug: cliDebug,
  });
}

function createHubApiForContext(ctx: CommandContext): HubApi {
  return createTypedHubApiForContext((name, args = [], timeout) =>
    hubCallByName(ctx, name, args, timeout),
  );
}

function toIso(value: unknown): string | null {
  if (value == null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  return String(value);
}

function serializeLroSummary(summary: HubLroSummary): Record<string, unknown> {
  return {
    op_id: summary.op_id,
    kind: summary.kind,
    scope_type: summary.scope_type,
    scope_id: summary.scope_id,
    status: summary.status,
    error: summary.error ?? null,
    created_by: summary.created_by ?? null,
    owner_type: summary.owner_type ?? null,
    owner_id: summary.owner_id ?? null,
    attempt: summary.attempt,
    progress_summary: summary.progress_summary ?? null,
    result: summary.result ?? null,
    input: summary.input ?? null,
    created_at: toIso(summary.created_at),
    started_at: toIso(summary.started_at),
    finished_at: toIso(summary.finished_at),
    updated_at: toIso(summary.updated_at),
    expires_at: toIso(summary.expires_at),
    dismissed_at: toIso(summary.dismissed_at),
    dismissed_by: summary.dismissed_by ?? null,
  };
}

function projectState(value: ProjectRow["state"]): string {
  return projectStateCore(value);
}

async function queryProjects({
  ctx,
  project_id,
  title,
  host_id,
  limit,
}: {
  ctx: CommandContext;
  project_id?: string;
  title?: string;
  host_id?: string | null;
  limit: number;
}): Promise<ProjectRow[]> {
  return await queryProjectsCore<ProjectRow>({
    ctx,
    project_id,
    title,
    host_id,
    limit,
  });
}

async function resolveProject(
  ctx: CommandContext,
  identifier: string,
): Promise<ProjectRow> {
  return await resolveProjectCore<ProjectRow>(
    ctx,
    identifier,
    WORKSPACE_CACHE_TTL_MS,
  );
}

async function resolveProjectFromArgOrContext(
  ctx: CommandContext,
  identifier?: string,
  cwd = process.cwd(),
): Promise<ProjectRow> {
  if (
    ctx.currentProjectId &&
    (!identifier?.trim() || identifier.trim() === ctx.currentProjectId)
  ) {
    return {
      project_id: ctx.currentProjectId,
      title: ctx.currentProjectId,
      host_id: null,
    };
  }
  return await resolveProjectFromArgOrContextCore<ProjectRow>({
    ctx,
    identifier,
    cwd,
    projectCacheTtlMs: WORKSPACE_CACHE_TTL_MS,
    readProjectContext,
    projectContextPath,
  });
}

function projectUserRole(
  project: Pick<ProjectRow, "users" | "users_summary">,
  accountId: string,
): string | undefined {
  const entry =
    project.users?.[accountId] ?? project.users_summary?.[accountId];
  return typeof entry === "string" ? entry : entry?.group;
}

function normalizeUserSearchName(row: UserSearchResult): string {
  return normalizeUserSearchNameCore(row);
}

async function resolveAccountByIdentifier(
  ctx: CommandContext,
  identifier: string,
): Promise<UserSearchResult> {
  return await resolveAccountByIdentifierCore(ctx, identifier);
}

function serializeInviteRow(
  invite: ProjectCollabInviteRow,
): Record<string, unknown> {
  const inviterName = displayNameFromAccount({
    display_name: invite.inviter_name,
    first_name: invite.inviter_first_name,
    last_name: invite.inviter_last_name,
  });
  const inviteeName = displayNameFromAccount({
    display_name: invite.invitee_name,
    first_name: invite.invitee_first_name,
    last_name: invite.invitee_last_name,
  });
  return {
    invite_id: invite.invite_id,
    project_id: invite.project_id,
    project_title: invite.project_title ?? null,
    project_description: invite.project_description ?? null,
    inviter_account_id: invite.inviter_account_id,
    inviter_name: inviterName || null,
    inviter_email_address: invite.inviter_email_address ?? null,
    invitee_account_id: invite.invitee_account_id,
    invitee_name: inviteeName || null,
    invitee_email_address: invite.invitee_email_address ?? null,
    status: invite.status,
    message: invite.message ?? null,
    responder_action: invite.responder_action ?? null,
    created: toIso(invite.created),
    updated: toIso(invite.updated),
    responded: toIso(invite.responded),
    expires: toIso(invite.expires),
    shared_projects_count: invite.shared_projects_count ?? 0,
    shared_projects_sample: invite.shared_projects_sample ?? [],
    prior_invites_accepted: invite.prior_invites_accepted ?? 0,
    prior_invites_declined: invite.prior_invites_declined ?? 0,
  };
}

function compactInviteRow(
  invite: ProjectCollabInviteRow,
  accountId: string,
): Record<string, unknown> {
  const inviterName =
    displayNameFromAccount({
      display_name: invite.inviter_name,
      first_name: invite.inviter_first_name,
      last_name: invite.inviter_last_name,
    }) || invite.inviter_account_id;
  const inviteeName =
    displayNameFromAccount({
      display_name: invite.invitee_name,
      first_name: invite.invitee_first_name,
      last_name: invite.invitee_last_name,
    }) || invite.invitee_account_id;
  const outbound = invite.inviter_account_id === accountId;
  const inbound = invite.invitee_account_id === accountId;
  const direction = outbound ? "outbound" : inbound ? "inbound" : "related";
  const other = outbound ? inviteeName : inviterName;
  return {
    invite_id: invite.invite_id,
    project: invite.project_title ?? invite.project_id,
    direction,
    with: other,
    status: invite.status,
    created: toIso(invite.created),
    responded: toIso(invite.responded),
  };
}

function isProjectHostAuthError(err: unknown): boolean {
  const mesg = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  return (
    mesg.includes("missing project-host bearer token") ||
    mesg.includes("project-host auth token") ||
    mesg.includes("jwt") ||
    mesg.includes("unauthorized")
  );
}

function localProxyProjectHostAddress(
  apiBaseUrl: string,
  routeId: string,
): string {
  const url = new URL(normalizeUrl(apiBaseUrl));
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = `${base}/${routeId}`.replace(/\/+/g, "/");
  if (!url.pathname.startsWith("/")) {
    url.pathname = `/${url.pathname}`;
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

async function issueProjectHostAuthToken(
  ctx: CommandContext,
  state: RoutedProjectHostClientState,
  project_id: string,
): Promise<string> {
  const now = Date.now();
  if (
    state.token &&
    state.expiresAt &&
    now < state.expiresAt - PROJECT_HOST_TOKEN_TTL_LEEWAY_MS
  ) {
    state.tokenSource = "memory";
    return state.token;
  }
  if (state.tokenInFlight) {
    return await state.tokenInFlight;
  }

  state.tokenInFlight = (async () => {
    const apiKey = apiKeyForProject(ctx, project_id);
    if (apiKey) {
      const access = await getProjectHostAccessWithApiKey({
        apiBaseUrl: ctx.apiBaseUrl,
        apiKey,
        project_id,
      });
      if (access.host_id !== state.host_id) {
        throw new Error("project host changed; retry the command");
      }
      const claims = JSON.parse(
        Buffer.from(access.token.split(".")[1], "base64url").toString("utf8"),
      );
      if (
        claims?.api_key?.project_id !== project_id ||
        claims?.api_key?.account_id !== ctx.accountId ||
        claims?.api_key?.reply_prefix !== `_INBOX.api-key-${claims.jti}`
      ) {
        throw new Error("invalid project-host API key token response");
      }
      state.token = access.token;
      state.expiresAt = access.expires_at;
      state.apiKeyBinding = claims.api_key;
      state.tokenSource = "hub";
      return access.token;
    }
    const issued = await ctx.hub.hosts.issueProjectHostAuthToken({
      host_id: state.host_id,
      project_id,
    });
    state.token = issued.token;
    state.expiresAt = issued.expires_at;
    state.tokenSource = "hub";
    return issued.token;
  })().finally(() => {
    delete state.tokenInFlight;
  });

  return await state.tokenInFlight;
}

function invalidateProjectHostAuthToken(
  state: RoutedProjectHostClientState,
): void {
  delete state.token;
  delete state.expiresAt;
  delete state.tokenSource;
  delete state.tokenInFlight;
  delete state.apiKeyBinding;
}

function routedProjectHostCacheKey(
  ctx: CommandContext,
  project: Pick<ProjectRow, "project_id" | "host_id">,
): string {
  return apiKeyForProject(ctx, project.project_id)
    ? `${project.host_id}:${project.project_id}`
    : `${project.host_id}`;
}

function closeRoutedProjectHostClient(
  ctx: CommandContext,
  host_id: string,
): void {
  const current = ctx.routedProjectHostClients[host_id];
  if (!current) return;
  try {
    current.client?.close();
  } catch {
    // ignore close errors
  }
  delete ctx.routedProjectHostClients[host_id];
}

async function getOrCreateRoutedProjectHostClient(
  ctx: CommandContext,
  project: ProjectRow,
  allowTokenRetry = true,
  knownConnection?: HostConnectionInfo | null,
): Promise<RoutedProjectHostClientState> {
  const host_id = project.host_id;
  if (!host_id) {
    throw new Error("project has no assigned host");
  }
  const cacheKey = routedProjectHostCacheKey(ctx, project);
  const apiKey = apiKeyForProject(ctx, project.project_id);

  let connection: HostConnectionInfo | undefined;
  const cachedConnection = ctx.hostConnectionCache.get(cacheKey);
  if (cachedConnection && Date.now() < cachedConnection.expiresAt) {
    connection = cachedConnection.connection;
  }
  if (!connection && knownConnection) {
    connection = knownConnection;
    ctx.hostConnectionCache.set(cacheKey, {
      connection,
      expiresAt: Date.now() + HOST_CONNECTION_CACHE_TTL_MS,
    });
  }
  if (!connection) {
    if (apiKey) {
      const access = await getProjectHostAccessWithApiKey({
        apiBaseUrl: ctx.apiBaseUrl,
        apiKey,
        project_id: project.project_id,
      });
      if (access.host_id !== host_id) {
        throw new Error("project host changed; retry the command");
      }
      connection = {
        host_id,
        connect_url: access.connect_url,
        local_proxy: access.local_proxy,
      };
    } else {
      connection = await ctx.hub.hosts.resolveHostConnection({
        host_id,
        project_id: project.project_id,
      });
    }
    ctx.hostConnectionCache.set(cacheKey, {
      connection,
      expiresAt: Date.now() + HOST_CONNECTION_CACHE_TTL_MS,
    });
  }
  const address = connection.local_proxy
    ? localProxyProjectHostAddress(ctx.apiBaseUrl, project.project_id)
    : connection.connect_url
      ? normalizeUrl(connection.connect_url)
      : "";
  if (!address) {
    throw new Error(
      `host '${host_id}' has no connect_url and is not local_proxy`,
    );
  }

  const existing = ctx.routedProjectHostClients[cacheKey];
  if (
    existing &&
    existing.address === address &&
    existing.client &&
    (!apiKey ||
      (existing.expiresAt != null && Date.now() < existing.expiresAt - 1_000))
  ) {
    return existing;
  }
  if (existing) {
    closeRoutedProjectHostClient(ctx, cacheKey);
  }

  const state: RoutedProjectHostClientState = {
    host_id,
    address,
  };
  const cookie = connection.local_proxy
    ? buildCookieHeader(ctx.apiBaseUrl, ctx.globals, {
        includeHubPassword: false,
      })
    : undefined;
  const relay = await selectProjectApiRelayTransport({
    apiBaseUrl: ctx.apiBaseUrl,
    credentialSite:
      ctx.globals.directAuthSite ??
      (ctx.globals.disableEnvAuthDefaults ? ctx.apiBaseUrl : undefined),
    host: { host_id, project_id: project.project_id },
  });
  const routed = connectConat({
    address: relay?.address ?? address,
    noCache: true,
    reconnection: !!apiKey,
    extraHeaders: {
      ...relay?.extraHeaders,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    auth: async (cb) => {
      try {
        const token = await issueProjectHostAuthToken(
          ctx,
          state,
          project.project_id,
        );
        cb({ bearer: token });
      } catch (err) {
        cliDebug("project-host token issuance failed", {
          host_id,
          err: err instanceof Error ? err.message : `${err}`,
        });
        cb({});
      }
    },
  });
  state.client = routed;
  routed.inboxPrefixHook = (info) => {
    if (apiKey) return state.apiKeyBinding?.reply_prefix;
    const user = info?.user as
      | {
          account_id?: string;
          project_id?: string;
          hub_id?: string;
          host_id?: string;
          auth_api_key_reply_prefix?: string;
        }
      | undefined;
    if (!user) return undefined;
    return inboxPrefix({
      account_id: user.account_id,
      project_id: user.project_id,
      hub_id: user.hub_id,
      host_id: user.host_id,
      auth_api_key_reply_prefix: user.auth_api_key_reply_prefix,
    });
  };
  routed.conn.on("connect_error", (err: unknown) => {
    if (isProjectHostAuthError(err)) {
      invalidateProjectHostAuthToken(state);
    }
  });
  if (apiKey) {
    reconnectApiKeyProjectHostAfterLease(routed, () =>
      invalidateProjectHostAuthToken(state),
    );
  }
  ctx.routedProjectHostClients[cacheKey] = state;

  const signInTimeoutMs = Math.min(ctx.timeoutMs, MAX_TRANSPORT_TIMEOUT_MS);
  try {
    await withTimeout(
      routed.waitUntilSignedIn({ timeout: signInTimeoutMs }),
      signInTimeoutMs,
      `timeout while waiting for project-host sign-in (${signInTimeoutMs}ms)`,
    );
  } catch (err) {
    const hadToken = !!state.token;
    const shouldRetryWithFreshToken =
      allowTokenRetry && (hadToken || isProjectHostAuthError(err));
    closeRoutedProjectHostClient(ctx, cacheKey);
    if (shouldRetryWithFreshToken) {
      invalidateProjectHostAuthToken(state);
      return await getOrCreateRoutedProjectHostClient(
        ctx,
        project,
        false,
        knownConnection,
      );
    }
    throw err;
  }

  return state;
}

async function resolveProjectFilesystem(
  ctx: CommandContext,
  projectIdentifier?: string,
  cwd = process.cwd(),
): Promise<{ project: ProjectRow; fs: FilesystemClient; readOnly?: boolean }> {
  // The credential's own project: the same connection `project exec` uses,
  // with no account-level routing lookup.
  const current = await resolveCurrentProjectConatClient(
    ctx,
    projectIdentifier,
  );
  if (current) {
    return {
      project: current.project,
      fs: fsClient({
        client: current.client,
        subject: fsSubject({ project_id: current.project.project_id }),
        timeout: ctx.timeoutMs,
      }),
    };
  }
  const project = await resolveProjectFromArgOrContext(
    ctx,
    projectIdentifier,
    cwd,
  );
  const routed = await getOrCreateRoutedProjectHostClient(ctx, project);
  if (!routed.client) {
    throw new Error(
      `internal error: routed client missing for host ${routed.host_id}`,
    );
  }
  const readOnly = apiKeyForProject(ctx, project.project_id)
    ? !!routed.apiKeyBinding?.viewer_policy_hash
    : isProjectViewerRole(projectUserRole(project, ctx.accountId));
  const timeout = Math.max(30_000, Math.min(ctx.timeoutMs, 30 * 60_000));
  if (readOnly) {
    const binding = routed.apiKeyBinding;
    const fs = binding?.viewer_policy_hash
      ? fsClient({
          client: routed.client,
          subject: apiKeyViewerFsSubject({
            project_id: project.project_id,
            account_id: ctx.accountId,
            key_id: binding.key_id,
            scope_revision: binding.scope_revision,
            viewer_policy_hash: binding.viewer_policy_hash,
          }),
          timeout,
        })
      : routed.client.viewerFs({
          project_id: project.project_id,
          account_id: ctx.accountId,
          timeout,
        });
    return { project, fs, readOnly };
  }
  const fs = fsClient({
    client: routed.client,
    subject: fsSubject({ project_id: project.project_id }),
    timeout,
  });
  return { project, fs };
}

async function resolveShareFilesystem(
  ctx: CommandContext,
  share: {
    project_id: string;
    id: string;
    host_id?: string | null;
    host_connection?: HostConnectionInfo | null;
  },
): Promise<FilesystemClient> {
  const host_id = `${share.host_id ?? ""}`.trim();
  if (!host_id) {
    throw new Error("published share project has no assigned host");
  }
  const routed = await getOrCreateRoutedProjectHostClient(
    ctx,
    {
      project_id: share.project_id,
      title: share.project_id,
      host_id,
    },
    true,
    share.host_connection ?? null,
  );
  if (!routed.client) {
    throw new Error(
      `internal error: routed client missing for host ${routed.host_id}`,
    );
  }
  return routed.client.shareFs({
    project_id: share.project_id,
    share_id: share.id,
    account_id: ctx.accountId,
    timeout: Math.max(30_000, Math.min(ctx.timeoutMs, 30 * 60_000)),
  });
}

async function resolveProjectApi(
  ctx: CommandContext,
  projectIdentifier?: string,
  cwd = process.cwd(),
): Promise<{ project: ProjectRow; api: ProjectApi }> {
  const { project, client } = await resolveProjectConatClient(
    ctx,
    projectIdentifier,
    cwd,
  );
  const api = projectApiClient({
    project_id: project.project_id,
    client,
    timeout: Math.max(1_000, Math.min(ctx.timeoutMs, ctx.rpcTimeoutMs)),
  });
  return { project, api };
}

async function resolveProjectProjectApi(
  ctx: CommandContext,
  projectIdentifier?: string,
  cwd = process.cwd(),
): Promise<{ project: ProjectRow; api: ProjectApi }> {
  const { project, api } = await resolveProjectApi(ctx, projectIdentifier, cwd);
  return { project, api };
}

async function resolveCurrentProjectConatClient(
  ctx: CommandContext,
  projectIdentifier?: string,
): Promise<{ project: ProjectRow; client: ConatClient } | undefined> {
  return await resolveCurrentProjectConatClientCore<ConatClient>({
    ctx,
    projectIdentifier,
    agentMode: isCliAgentModeEnabled(),
    openCurrentProjectConnection,
    maxTransportTimeoutMs: MAX_TRANSPORT_TIMEOUT_MS,
  });
}

async function resolveProjectConatClient(
  ctx: CommandContext,
  projectIdentifier?: string,
  cwd = process.cwd(),
): Promise<{ project: ProjectRow; client: ConatClient }> {
  const current = await resolveCurrentProjectConatClient(
    ctx,
    projectIdentifier,
  );
  if (current) return current;
  const project = await resolveProjectFromArgOrContext(
    ctx,
    projectIdentifier,
    cwd,
  );
  const routed = await getOrCreateRoutedProjectHostClient(ctx, project);
  if (!routed.client) {
    throw new Error(
      `internal error: routed client missing for host ${routed.host_id}`,
    );
  }
  return { project, client: routed.client };
}

const {
  projectFileListData,
  projectFileCatData,
  projectFilePutData,
  projectFileGetData,
  projectFilePutFileData,
  projectFileGetFileData,
  projectCopyPathData,
  projectFileRmData,
  projectFileMkdirData,
  projectFileRgData,
  projectFileFdData,
  runProjectFileCheck,
  runProjectFileCheckBench,
  parsePositiveInteger,
} = createProjectFileOps<CommandContext>({
  resolveProjectFilesystem,
  resolveProjectFromArgOrContext,
  asUtf8,
  normalizeProcessExitCode,
  normalizeBoolean,
});

const {
  readAllStdin,
  buildCodexSessionConfig,
  projectCodexExecData,
  streamCodexHumanMessage,
  projectCodexAuthStatusData,
  projectCodexDeviceAuthStartData,
  projectCodexDeviceAuthStatusData,
  projectCodexDeviceAuthCancelData,
  projectCodexAuthUploadFileData,
} = createProjectCodexOps<CommandContext, ProjectRow>({
  resolveProjectFromArgOrContext,
  getOrCreateRoutedProjectHostClient,
  projectHostHubCallAccount,
  toIso,
  readFileLocal,
});

const {
  projectChatSendData,
  projectChatThreadCreateData,
  projectChatThreadForkData,
  projectChatArtifactData,
  projectChatTurnMetaData,
  projectChatThreadStatusData,
  projectChatThreadSetModelData,
  projectChatActivityData,
} = createProjectChatOps<CommandContext, ProjectRow>({
  resolveProjectConatClient,
  readAccountSettings: (ctx) =>
    readChatSendAccountSettings(ctx.hub.db, ctx.accountId),
});

const {
  projectJupyterCellsData,
  projectJupyterKernelData,
  projectJupyterRestartData,
  projectJupyterInterruptData,
  projectJupyterStatusData,
  projectJupyterSaveData,
  projectJupyterSetKernelData,
  projectJupyterSetCellData,
  projectJupyterInsertCellData,
  projectJupyterDeleteCellsData,
  projectJupyterMoveCellData,
  projectJupyterOutputsData,
  projectJupyterClearOutputsData,
  projectJupyterMetadataData,
  projectJupyterTrustData,
  projectJupyterRunSession,
  projectJupyterLiveRunSession,
} = createProjectJupyterOps<CommandContext, ProjectRow>({
  resolveProjectConatClient,
});

const {
  expandUserPath,
  normalizeSyncKeyBasePath,
  syncKeyPublicPath,
  normalizeProjectSshConfigPath,
  normalizeProjectSshHostAlias,
  projectSshConfigBlockMarkers,
  removeProjectSshConfigBlock,
  readSyncPublicKey,
  ensureSyncKeyPair,
  installSyncPublicKey: installProjectSyncPublicKey,
  resolveProjectSshTarget,
  resolveProjectSshConnection,
  runReflectSyncCli,
  listReflectForwards,
  parseCreatedForwardId,
  forwardsForProject,
  formatReflectForwardRow,
  terminateReflectForwards,
  reflectSyncHomeDir,
  reflectSyncSessionDbPath,
} = createProjectSyncOps<CommandContext, ProjectRow>({
  resolveProjectFilesystem,
  resolveProjectFromArgOrContext,
  parseSshServer,
  authConfigPath,
  resolveModule: (specifier) => requireCjs.resolve(specifier),
});

const { withProjectTasksSession: withProjectTasksSessionCore } =
  createProjectTasksOps<CommandContext, ProjectRow>({
    resolveProjectConatClient,
  });

async function withProjectTasksSession<T>(
  ctx: CommandContext,
  options: Parameters<typeof withProjectTasksSessionCore>[1],
  fn: (args: { project: ProjectRow; session: any; path: string }) => Promise<T>,
): Promise<T> {
  return await withProjectTasksSessionCore(
    ctx,
    options,
    async ({ project, session, path }) => {
      return await fn({ project, session, path });
    },
  );
}

const tasksApi = createTasksApi<CommandContext, ProjectRow>({
  withProjectTasksSession,
});

const textApi = createLiveTextBinder<CommandContext, ProjectRow>({
  resolveProjectConatClient,
});

const timeTravelApi = createLiveTimeTravelBinder<CommandContext, ProjectRow>({
  resolveProjectConatClient,
});

const exportApi = createExportApi<CommandContext>({
  getDefaults: (ctx) => ({
    apiBaseUrl: ctx.apiBaseUrl,
    bearer: ctx.globals.bearer,
    projectId: process.env.COCALC_PROJECT_ID,
  }),
});

const importApi = createImportApi<CommandContext, ProjectRow>({
  getDefaults: (ctx) => ({
    apiBaseUrl: ctx.apiBaseUrl,
    bearer: ctx.globals.bearer,
    projectId: process.env.COCALC_PROJECT_ID,
    accountId: ctx.accountId,
  }),
  resolveProjectConatClient,
});

async function projectHostHubCallAccount<T>(
  ctx: CommandContext,
  project: ProjectRow,
  name: string,
  args: any[] = [],
  timeout?: number,
  allowAuthRetry = true,
): Promise<T> {
  const routed = await getOrCreateRoutedProjectHostClient(ctx, project);
  if (!routed.client) {
    throw new Error(
      `internal error: routed client missing for host ${routed.host_id}`,
    );
  }
  const timeoutMs = timeout ?? ctx.timeoutMs;
  const rpcTimeoutMs = Math.max(1_000, Math.min(timeoutMs, ctx.rpcTimeoutMs));
  cliDebug("projectHostHubCallAccount", {
    name,
    timeoutMs,
    rpcTimeoutMs,
    account_id: ctx.accountId,
    project_id: project.project_id,
    host_id: project.host_id,
  });
  try {
    return (await withTimeout(
      callHub({
        client: routed.client,
        account_id: ctx.accountId,
        name,
        args,
        timeout: rpcTimeoutMs,
      }),
      rpcTimeoutMs,
      `timeout waiting for project-host response: ${name} (${rpcTimeoutMs}ms)`,
    )) as T;
  } catch (err) {
    if (allowAuthRetry && isProjectHostAuthError(err) && project.host_id) {
      closeRoutedProjectHostClient(
        ctx,
        routedProjectHostCacheKey(ctx, project),
      );
      return await projectHostHubCallAccount(
        ctx,
        project,
        name,
        args,
        timeout,
        false,
      );
    }
    throw err;
  }
}

async function resolveHost(
  ctx: CommandContext,
  identifier: string,
  opts: ResolveHostOptions = {},
): Promise<HostRow> {
  return await resolveHostCore<HostRow>(ctx, identifier, opts);
}

async function resolveHostTarget(
  ctx: CommandContext,
  identifier: string,
): Promise<ResolvedHostTarget> {
  return await resolveHostTargetCore(ctx, identifier);
}

async function resolveHostForDisplay(
  ctx: CommandContext,
  host_id: string,
): Promise<HostRow | null> {
  return await resolveHostForDisplayCore<HostRow>(ctx, host_id);
}

async function listHosts(
  ctx: CommandContext,
  opts: {
    include_deleted?: boolean;
    catalog?: boolean;
    admin_view?: boolean;
  } = {},
): Promise<HostRow[]> {
  return await listHostsCore<HostRow>(ctx, opts);
}
const { waitForHostCreateReady, resolveHostSshEndpoint } = createHostHelpers<
  CommandContext,
  HostRow
>({
  listHosts,
  resolveHost,
  parseSshServer,
  cliDebug,
});

async function waitForLro(
  ctx: CommandContext,
  opId: string,
  {
    timeoutMs,
    pollMs,
    onUpdate,
    scope,
  }: {
    timeoutMs: number;
    pollMs: number;
    onUpdate?: Parameters<typeof waitForLroCore>[0]["onUpdate"];
    scope?: Parameters<typeof waitForLroCore>[0]["scope"];
  },
): Promise<LroStatus> {
  return await waitForLroCore({
    hub: ctx.hub,
    opId,
    timeoutMs,
    pollMs,
    terminalStatuses: TERMINAL_LRO_STATUSES,
    onUpdate,
    scope,
  });
}

async function waitForProjectPlacement(
  ctx: CommandContext,
  projectId: string,
  hostId: string,
  {
    timeoutMs,
    pollMs,
  }: {
    timeoutMs: number;
    pollMs: number;
  },
): Promise<boolean> {
  return await waitForProjectPlacementCore({
    projectId,
    hostId,
    timeoutMs,
    pollMs,
    getHostId: async (id) => {
      const rows = await queryProjects({ ctx, project_id: id, limit: 1 });
      return rows[0]?.host_id;
    },
  });
}

async function waitForProjectNotRunning(
  ctx: CommandContext,
  projectId: string,
  {
    timeoutMs,
    pollMs,
  }: {
    timeoutMs: number;
    pollMs: number;
  },
): Promise<{ ok: boolean; state: string }> {
  return await waitForWorkspaceNotRunningCore({
    projectId,
    timeoutMs,
    pollMs,
    getState: async (id) => {
      const state = await ctx.hub.projects.getProjectState({
        project_id: id,
      });
      return projectState(state);
    },
  });
}

async function confirmHardProjectDelete({
  project_id,
  title,
  backupRetentionDays,
  purgeBackupsNow,
}: {
  project_id: string;
  title?: string;
  backupRetentionDays: number;
  purgeBackupsNow: boolean;
}): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "hard delete requires interactive confirmation; pass --yes to continue non-interactively",
    );
  }
  const expected = project_id;
  const backupMessage = purgeBackupsNow
    ? "File backups will be purged immediately."
    : backupRetentionDays > 0
      ? `Only file backups are retained for ${backupRetentionDays} day(s), then purged.`
      : "File backups will be purged immediately.";
  console.error(
    "WARNING: hard delete immediately and permanently removes project metadata (title/description, collaborators, invites, logs, API keys, shares, etc.).",
  );
  console.error(
    "Only file backup data can be restored while retention is active.",
  );
  console.error(backupMessage);
  console.error(
    `Type project_id '${expected}' to permanently delete project '${title?.trim() || project_id}'.`,
  );
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (await rl.question("Confirm: ")).trim();
    if (answer !== expected) {
      throw new Error("hard delete confirmation did not match; aborting");
    }
  } finally {
    rl.close();
  }
}

async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveProxyUrl({
  ctx,
  projectIdentifier,
  port,
  hostIdentifier,
}: {
  ctx: CommandContext;
  projectIdentifier: string;
  port: number;
  hostIdentifier?: string;
}): Promise<{
  project_id: string;
  host_id: string;
  url: string;
  local_proxy: boolean;
}> {
  const project = await resolveProject(ctx, projectIdentifier);
  const apiKey = apiKeyForProject(ctx, project.project_id);
  if (apiKey) {
    const { resolveScopedProxyUrl } =
      await import("./core/scoped-project-proxy");
    return await resolveScopedProxyUrl({
      apiBaseUrl: ctx.apiBaseUrl,
      apiKey,
      project_id: project.project_id,
      port,
      hostIdentifier,
    });
  }
  // The hub authorizes the project's host through the project, so
  // collaborators on another owner's host get a connection too.
  const { host_id, local_proxy, base } = await resolveProjectHostProxyBase(
    ctx,
    {
      project_id: project.project_id,
      host_id: project.host_id,
      explicitHost: hostIdentifier,
      apiBaseUrl: ctx.apiBaseUrl,
    },
  );

  return {
    project_id: project.project_id,
    host_id,
    local_proxy,
    url: `${base}/${project.project_id}/proxy/${port}/`,
  };
}

const { serveDaemon, runDaemonRequestFromCommand } =
  createDaemonServerOps<CommandContext>({
    daemonContextKey,
    prepareDaemonContextGlobals: prepareDaemonAuthGlobals,
    contextForGlobals: (globals) =>
      contextForGlobals(globals, { projectOnly: {} }),
    closeCommandContext,
    globalsFrom,
    daemonRequestGlobals: (globals) => {
      const applied = applyAuthProfile(globals, loadAuthConfig());
      const resolved = effectiveDaemonGlobals(
        {
          ...globals,
          ...applied.globals,
          profile: applied.profile,
          disableEnvAuthDefaults:
            globals.disableEnvAuthDefaults || applied.fromProfile,
        },
        { defaultApiBaseUrl },
      );
      return { ...resolved, profile: "_env", disableEnvAuthDefaults: true };
    },
    daemonContextMeta: (ctx) => ({
      api: ctx.apiBaseUrl,
      account_id: ctx.accountId,
    }),
    projectFileListData,
    projectFileCatData,
    projectFilePutData,
    projectFileGetData,
    projectFileRmData,
    projectFileMkdirData,
    projectFileRgData,
    projectFileFdData,
  });

function shouldUseDaemonForFileOps(globals: GlobalOptions): boolean {
  return shouldUseFileOpsDaemon(globals);
}

function emitWorkspaceFileCatHumanContent(content: string): void {
  process.stdout.write(content);
  if (!content.endsWith("\n")) {
    process.stdout.write("\n");
  }
}

const emitProjectFileCatHumanContent = emitWorkspaceFileCatHumanContent;

const program = new Command();

function cliVersionDisplay(): string {
  const build = (
    globalThis as { __COCALC_CLI_BUILD__?: { git: string; dirty: boolean } }
  ).__COCALC_CLI_BUILD__;
  const artifactId = process.env.COCALC_CLI_ARTIFACT_ID?.trim();
  const releaseVersion = process.env.COCALC_CLI_VERSION?.trim();
  const publishedAt = process.env.COCALC_CLI_PUBLISHED_AT?.trim();
  const git = (
    process.env.COCALC_CLI_GIT_SHORT ||
    process.env.COCALC_CLI_GIT_COMMIT ||
    (build ? `${build.git}${build.dirty ? "-dirty" : ""}` : "") ||
    ""
  ).trim();
  const version = artifactId || releaseVersion || pkg.version;
  const details = [
    publishedAt ? `published ${publishedAt}` : "",
    git ? `git ${git}` : "",
  ].filter(Boolean);
  return details.length ? `${version} (${details.join(", ")})` : version;
}

program
  .name("cocalc")
  .description("CoCalc CLI (Phase 0)")
  .version(cliVersionDisplay())
  .option("--json", "output machine-readable JSON")
  .option("--output <format>", "output format (table|json|yaml)", "table")
  .option("-q, --quiet", "suppress human-formatted success output")
  .option("--no-daemon", "disable CLI daemon usage")
  .option("--verbose", "enable verbose debug logging to stderr")
  .option("--profile <name>", "auth profile name (default: current profile)")
  .option("--account-id <uuid>", "account id to use for API calls")
  .option("--api <url>", "hub base URL")
  .option(
    "--transport <mode>",
    "API transport: auto (relay-preferred), direct, or relay",
  )
  .option("--timeout <duration>", "wait timeout (default: 600s)", "600s")
  .option("--rpc-timeout <duration>", "per-RPC timeout (default: 30s)", "30s")
  .option("--poll-ms <duration>", "poll interval (default: 1s)", "1s")
  .option("--api-key <key>", "account api key (also read from COCALC_API_KEY)")
  .option("--api-key-file <path>", "read an account API key from a file")
  .option("--cookie <cookie>", "raw Cookie header value")
  .option(
    "--cookie-file <path>",
    "read the Cookie header value from a private file (replaces all other credentials)",
  )
  .option("--bearer <token>", "bearer token for conat authorization")
  .option(
    "--disable-env-auth-defaults",
    "do not read ambient COCALC_* auth environment variables",
  )
  .option(
    "--hub-password <password-or-file>",
    "hub system password for local dev",
  )
  .showHelpAfterError();

program.hook("preAction", (_command, action) => {
  const mode = action.optsWithGlobals().transport;
  if (mode != null) process.env.COCALC_CLI_TRANSPORT = mode;
  apiTransportMode();
});

for (const spec of Object.values(PRODUCT_SPECS)) {
  program
    .command(`${spec.command} [args...]`)
    .description(`run ${spec.binary} (installs it if missing)`)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (args: string[] | undefined, command: Command) => {
      try {
        await runProductCommand(spec, args ?? [], {
          commandExists,
          runCommand,
        });
      } catch (error) {
        emitError(
          { globals: globalsFrom(command) },
          `cocalc ${spec.command}`,
          error,
        );
        process.exitCode = 1;
      }
    });
}

const daemonCommandDeps = {
  runLocalCommand,
  startDaemonProcess,
  daemonSocketPath,
  daemonPidPath,
  daemonLogPath,
  readDaemonPid,
  pingDaemon,
  sendDaemonRequest,
  daemonRequestId,
  serveDaemon,
} satisfies DaemonCommandDeps;

registerDaemonCommand(program, daemonCommandDeps);

const authCommandDeps = {
  env: process.env,
  runLocalCommand,
  authConfigPath,
  loadAuthConfig,
  selectedProfileName,
  applyAuthProfile,
  normalizeUrl,
  defaultApiBaseUrl: defaultAccountApiBaseUrl,
  getExplicitAccountId,
  durationToMs,
  connectRemote,
  resolveAccountIdFromRemote,
  buildCookieHeader,
  cookieNameFor,
  normalizeSecretValue,
  maskSecret,
  sanitizeProfileName,
  profileFromGlobals,
  saveAuthConfig,
  maybeCreateLocalDevRememberMeCookie,
} satisfies AuthCommandDeps;

registerAuthCommand(program, authCommandDeps);
const projectCommandDeps = {
  withContext,
  resolveHost,
  resolveHostTarget,
  queryProjects,
  projectState: projectState,
  toIso,
  resolveProjectFromArgOrContext,
  resolveProject,
  saveProjectContext: saveProjectContext,
  projectContextPath: projectContextPath,
  clearProjectContext: clearWorkspaceContext,
  hubCallByName,
  isValidUUID,
  confirmHardProjectDelete,
  waitForLro,
  waitForProjectNotRunning,
  resolveProjectSshConnection,
  ensureSyncKeyPair,
  installSyncPublicKey: installProjectSyncPublicKey,
  runSshCheck,
  isLikelySshAuthFailure,
  runSsh,
  runLocalCommand,
  resolveCloudflaredBinary,
  ensureCloudflaredBinary,
  normalizeProjectSshHostAlias,
  normalizeProjectSshConfigPath,
  projectSshConfigBlockMarkers,
  removeProjectSshConfigBlock,
  emitProjectFileCatHumanContent,
  waitForProjectPlacement,
  normalizeSyncKeyBasePath,
  syncKeyPublicPath,
  readSyncPublicKey,
  resolveProjectSshTarget,
  runReflectSyncCli,
  parseCreatedForwardId,
  listReflectForwards,
  reflectSyncHomeDir,
  reflectSyncSessionDbPath,
  formatReflectForwardRow,
  forwardsForProject,
  terminateReflectForwards,
  readAllStdin,
  buildCodexSessionConfig,
  projectCodexExecData,
  streamCodexHumanMessage,
  projectCodexAuthStatusData,
  durationToMs,
  projectCodexDeviceAuthStartData,
  projectCodexDeviceAuthStatusData,
  projectCodexDeviceAuthCancelData,
  projectCodexAuthUploadFileData,
  resolveProjectConatClient,
  projectChatThreadForkData,
  projectChatThreadCreateData,
  projectChatSendData,
  projectChatArtifactData,
  projectChatTurnMetaData,
  projectChatThreadStatusData,
  projectChatThreadSetModelData,
  projectChatActivityData,
  projectJupyterCellsData,
  projectJupyterKernelData,
  projectJupyterRestartData,
  projectJupyterInterruptData,
  projectJupyterStatusData,
  projectJupyterSaveData,
  projectJupyterSetKernelData,
  projectJupyterSetCellData,
  projectJupyterInsertCellData,
  projectJupyterDeleteCellsData,
  projectJupyterMoveCellData,
  projectJupyterOutputsData,
  projectJupyterClearOutputsData,
  projectJupyterMetadataData,
  projectJupyterTrustData,
  projectJupyterRunSession,
  projectJupyterLiveRunSession,
  normalizeUserSearchName,
  resolveAccountByIdentifier,
  serializeInviteRow,
  compactInviteRow,
  globalsFrom,
  shouldUseDaemonForFileOps,
  runDaemonRequestFromCommand,
  emitSuccess,
  isDaemonTransportError,
  emitError,
  cliDebug,
  projectFileListData,
  projectFileCatData,
  readFileLocal,
  asObject,
  projectFilePutData,
  mkdirLocal,
  writeFileLocal,
  projectFileGetData,
  projectFilePutFileData,
  projectFileGetFileData,
  projectCopyPathData,
  projectFileRmData,
  projectFileMkdirData,
  projectFileRgData,
  projectFileFdData,
  contextForGlobals,
  runProjectFileCheckBench,
  printArrayTable,
  runProjectFileCheck,
  closeCommandContext,
  resolveProxyUrl,
  resolveProjectProjectApi,
  parsePositiveInteger,
  isRedirect,
  extractCookie,
  fetchWithTimeout,
  buildCookieHeader,
  PROJECT_HOST_HTTP_AUTH_QUERY_PARAM,
} satisfies ProjectCommandDeps;

registerProjectCommand(program, projectCommandDeps);
registerAgentCommand(program, projectCommandDeps);
registerSensorCommand(program, projectCommandDeps);
registerComputerCommand(program, projectCommandDeps);
const shareCommandDeps = {
  withContext,
  hubCallByName,
  resolveShareFilesystem,
  emitProjectFileCatHumanContent,
  writeFileLocal,
  mkdirLocal,
  waitForLro,
} satisfies ShareCommandDeps;

registerShareCommand(program, shareCommandDeps);
registerUrlCommand(program, { withContext });
const rootfsCommandDeps = {
  withContext,
  resolveProjectFromArgOrContext,
  resolveProjectProjectApi,
  waitForLro,
  serializeLroSummary,
} satisfies RootfsCommandDeps;

registerRootfsCommand(program, rootfsCommandDeps);

const opCommandDeps = {
  withContext,
  resolveProject,
  resolveHost,
  parseLroScopeType,
  serializeLroSummary,
  waitForLro,
} satisfies OpCommandDeps;

registerOpCommand(program, opCommandDeps);

const adminCommandDeps = {
  withContext,
  resolveAccountByIdentifier,
  isValidUUID,
  waitForLro,
} satisfies AdminCommandDeps;

registerAdminCommand(program, adminCommandDeps);

const accountCommandDeps = {
  withContext,
  toIso,
  resolveAccountByIdentifier,
} satisfies AccountCommandDeps;

registerAccountCommand(program, accountCommandDeps);

const membershipCommandDeps = {
  withContext,
  toIso,
  resolveAccountByIdentifier,
  resolveProject,
} satisfies MembershipCommandDeps;

registerMembershipCommand(program, membershipCommandDeps);

const bayCommandDeps = {
  withContext,
} satisfies BayCommandDeps;

registerBayCommand(program, bayCommandDeps);

const legacyMigrationCommandDeps = {
  withContext,
  hubCallByName,
  isValidUUID,
} satisfies LegacyMigrationCommandDeps;

registerLegacyMigrationCommand(program, legacyMigrationCommandDeps);

const rocketCommandDeps = {
  runCommand,
  commandExists,
  cwd: process.cwd(),
  env: process.env,
} satisfies RocketCommandDeps;

registerRocketCommand(program, rocketCommandDeps);

const softwareCommandDeps = {
  cwd: process.cwd(),
  env: process.env,
  runCommand,
} satisfies SoftwareCommandDeps;

registerSoftwareCommand(program, softwareCommandDeps);

const notificationsCommandDeps = {
  withContext,
} satisfies NotificationsCommandDeps;

registerNotificationsCommand(program, notificationsCommandDeps);

const loadCommandDeps = {
  withContext,
  runLocalCommand,
  queryProjects,
  resolveProjectFromArgOrContext,
} satisfies LoadCommandDeps;

registerLoadCommand(program, loadCommandDeps);

const devCommandDeps = {
  runLocalCommand,
  withContext,
  resolveHost,
  resolveHostTarget,
  resolveHostForDisplay,
  resolveProjectFromArgOrContext,
  resolveProjectProjectApi,
  waitForLro,
} satisfies DevCommandDeps;

registerDevCommand(program, devCommandDeps);

const migrateCommandDeps = {
  globalsFrom,
  contextForGlobals,
  closeCommandContext,
  emitSuccess,
  emitError,
  waitForLro,
  resolveProjectFromArgOrContext,
  isValidUUID,
} satisfies MigrateCommandDeps;

registerMigrateCommand(program, migrateCommandDeps);

const docsCommandDeps = {
  globalsFrom,
  emitSuccess,
  emitError: emitErrorCore,
  normalizeUrl,
} satisfies DocsCommandDeps;

registerDocsCommand(program, docsCommandDeps);

const persistCommandDeps = {
  runLocalCommand,
} satisfies PersistCommandDeps;

registerPersistCommand(program, persistCommandDeps);

const exportCommandDeps = {
  globalsFrom,
  emitSuccess,
  emitError,
  normalizeUrl,
} satisfies ExportCommandDeps;

registerExportCommand(program, exportCommandDeps);

const importCommandDeps = {
  globalsFrom,
  emitSuccess,
  emitError,
  normalizeUrl,
  withContext,
  importApi,
} satisfies ImportCommandDeps;

registerImportCommand(program, importCommandDeps);

const tasksCommandDeps = {
  withContext,
  tasksApi,
} satisfies TasksCommandDeps;

registerTasksCommand(program, tasksCommandDeps);

const codexCommandDeps = {
  withContext,
  toIso,
} satisfies CodexCommandDeps;

registerCodexCommand(program, codexCommandDeps);

const workspacesCommandDeps = {
  withContext,
  resolveProjectConatClient,
  authConfigPath,
  loadAuthConfig,
  saveAuthConfig,
  selectedProfileName,
  globalsFrom,
} satisfies WorkspacesCommandDeps;

registerWorkspacesCommand(program, workspacesCommandDeps);

const workspacesApi = createWorkspacesApi<
  CommandContext,
  {
    project_id: string;
    title: string;
    host_id: string | null;
  }
>({
  resolveProjectConatClient,
});

const execCommandDeps = {
  projectChatArtifactData,
  withContext,
  tasksApi,
  textApi,
  timeTravelApi,
  exportApi,
  importApi,
  workspacesApi,
} satisfies ExecCommandDeps;

registerExecCommand(program, execCommandDeps);

const browserCommandDeps = {
  createTestingContext: async ({ api, account_id, remember_me }) => {
    const profile = testingBrowserProfileName(api, account_id);
    const config = loadAuthConfig();
    // Replace, never merge: no operator credentials may survive in this profile.
    config.profiles[profile] = {
      api,
      account_id,
      cookie: `remember_me=${remember_me}`,
    };
    saveAuthConfig(config);
    clearAuthGrants(authConfigPath(), [profile]);
    const ctx = await contextForGlobals({
      profile,
      api,
      disableEnvAuthDefaults: true,
    });
    if (ctx.accountId !== account_id) {
      closeCommandContext(ctx);
      throw new Error("Testing profile authenticated as the wrong account");
    }
    return { ctx, profile, close: () => closeCommandContext(ctx) };
  },
  withContext,
  authConfigPath,
  loadAuthConfig,
  saveAuthConfig,
  selectedProfileName,
  globalsFrom,
  resolveProject,
  resolvePublicDirectoryShare: async (ctx, slug) =>
    await hubCallByName(ctx as any, "publicDirectoryShares.resolve", [
      { slug },
    ]),
  resolveProjectConatClient,
  createBrowserSessionClient,
} satisfies BrowserCommandDeps;

registerBrowserCommand(program, browserCommandDeps);

const cloudflareCommandDeps = {
  withContext,
} satisfies CloudflareCommandDeps;

registerCloudflareCommand(program, cloudflareCommandDeps);

/** `host list` with an explicit API key (--api-key-file or --api-key): the
 * host monitoring key's path, over HTTP only (no session, no Conat
 * connection). Returns false without one, for the usual session path. */
async function hostListWithApiKey(
  command: Command,
  opts: Record<string, unknown>,
): Promise<boolean> {
  let globals: GlobalOptions = globalsFrom(command);
  if (!globals.apiKeyFile && !normalizeOptionalSecret(globals.apiKey)) {
    return false;
  }
  let apiBaseUrl: string | undefined;
  try {
    const applied = applyAuthProfile(globals, loadAuthConfig());
    globals = resolveApiKeyFileGlobals(applied.globals as GlobalOptions);
    apiBaseUrl = globals.api ? normalizeUrl(globals.api) : defaultApiBaseUrl();
    assertMonitoringListOptions(opts);
    // (no row cap: an explicit --limit, even the default value, is refused)
    if (optionValueSource(command, "limit") === "cli") {
      throw Object.assign(
        new Error("--limit isn't available with an API key"),
        { code: "usage" },
      );
    }
    // (the server may take its 30 s per bay plus its own work: 60 s unless
    //  --rpc-timeout is given)
    const explicitTimeout = ["cli", "env"].includes(
      optionValueSource(command, "rpcTimeout") ?? "",
    );
    const rows = await listHostsWithMonitoringKey({
      apiBaseUrl,
      apiKey: normalizeOptionalSecret(globals.apiKey)!,
      timeoutMs: explicitTimeout
        ? durationToMs(globals.rpcTimeout, 60_000)
        : 60_000,
    });
    emitSuccess({ globals, apiBaseUrl }, "host list", rows);
  } catch (error) {
    emitError({ globals, apiBaseUrl }, "host list", error);
    process.exitCode = (error as any)?.code === "usage" ? 2 : 1;
  }
  return true;
}

const hostCommandDeps = {
  withContext,
  listHosts,
  resolveHost,
  resolveHostTarget,
  normalizeHostProviderValue,
  summarizeHostCatalogEntries,
  emitProjectFileCatHumanContent,
  parseHostSoftwareArtifactsOption,
  parseHostSoftwareChannelsOption,
  waitForLro,
  ensureSyncKeyPair,
  resolveHostSshEndpoint,
  expandUserPath,
  parseHostMachineJson,
  parseOptionalPositiveInteger,
  inferRegionFromZone,
  HOST_CREATE_DISK_TYPES,
  HOST_CREATE_STORAGE_MODES,
  waitForHostCreateReady,
  resolveProject,
  hostListWithApiKey,
} satisfies HostCommandDeps;

registerHostCommand(program, hostCommandDeps);

const vmCommandDeps = { withContext } satisfies VmCommandDeps;
registerVmCommand(program, vmCommandDeps);
registerComputeFundingCommand(program, { withContext });
registerUpdateCommand(program);

async function main() {
  try {
    const shortcut = process.argv[2] as ProductCommand | undefined;
    if (shortcut && (shortcut === "plus" || shortcut === "launchpad")) {
      const spec = PRODUCT_SPECS[shortcut];
      try {
        await runProductCommand(spec, process.argv.slice(3), {
          commandExists,
          runCommand,
        });
      } catch (error) {
        emitError(
          { globals: globalsFrom(program as unknown as Command) },
          `cocalc ${shortcut}`,
          error,
        );
        process.exitCode = 1;
      }
      return;
    }

    await program.parseAsync(process.argv);
  } catch (error) {
    emitError(
      { globals: globalsFrom(program as unknown as Command) },
      "cocalc",
      error,
    );
    process.exitCode = 1;
  } finally {
    // Conat/socket transports can keep handles open in short-lived CLI use.
    // Force termination so commands behave like normal Unix CLIs.
    await new Promise<void>((resolve) =>
      process.stdout.write("", () => resolve()),
    );
    await new Promise<void>((resolve) =>
      process.stderr.write("", () => resolve()),
    );
    process.exit(process.exitCode ?? 0);
  }
}

void main();
