import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  cliConnectorTurnContext,
  type CliConnector,
  type CliConnectorTurnToken,
} from "@cocalc/util/ai/cli-connectors";
import {
  applyCliConnectorEnv,
  siteCliConnectors,
  sweepStaleCliConnectorTokens,
  syncCliConnectorTokens,
  writeCliConnectorTools,
} from "./cli-connector-files";
import { agentNetworkSelfContext } from "./agent-network-self";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import { basename, dirname, join, isAbsolute } from "node:path";
import { URL } from "node:url";
import getLogger from "@cocalc/backend/logger";
import { podmanEnv } from "@cocalc/backend/podman/env";
import {
  execFilePodman,
  spawnPodmanPiped,
  type PodmanLaunchPolicy,
} from "@cocalc/backend/podman";
import {
  execLaunchPolicy,
  sideLaunchPolicy,
} from "@cocalc/project-runner/run/podman-launch";
import { argsJoin } from "@cocalc/util/args";
import { CODEX_APP_SERVER_FEATURE_ARGS } from "@cocalc/util/ai/codex";
import { RefcountLeaseManager } from "@cocalc/util/refcount/lease";
import {
  DEFAULT_PROJECT_RUNTIME_GID,
  DEFAULT_PROJECT_RUNTIME_HOME,
  DEFAULT_PROJECT_RUNTIME_UID,
  DEFAULT_PROJECT_RUNTIME_USER,
  projectRuntimeHomeRelativePath,
} from "@cocalc/util/project-runtime";
import type {
  CodexAppServerLoginHint,
  CodexAppServerRequest,
  CodexAppServerRequestHandler,
} from "@cocalc/ai/acp";
import {
  codexAuthJsonToAppServerLogin,
  setCodexProjectSpawner,
  TURN_MENTION_FILE_ENV,
  turnMentionFilePath,
} from "@cocalc/ai/acp";
import { hubApi } from "@cocalc/lite/hub/api";
import { which } from "@cocalc/backend/which";
import { localPath } from "@cocalc/project-runner/run/filesystem";
import {
  getImageNamePath,
  mount as mountRootFs,
  unmount,
} from "@cocalc/project-runner/run/rootfs";
import {
  networkArgument,
  podmanRuntimeArgs,
  projectPoolPodmanLauncher,
  resolveHostContainersInternalAddress,
  resolveSharedScratchMount,
  verifyProjectContainerInPool,
} from "@cocalc/project-runner/run/podman";
import { mountArg } from "@cocalc/backend/podman";
import {
  purgeCredentialShellSnapshots,
  SHELL_ENVIRONMENT_EXCLUDE_CONFIG,
} from "./shell-snapshots";
import { BeneathDir } from "../beneath-copy";
import { getEnvironment } from "@cocalc/project-runner/run/env";
import { getCoCalcMounts } from "@cocalc/project-runner/run/mounts";
import { resolveProjectHostPreferredMasterConatServer } from "../master-conat-server";
import { getProject } from "../sqlite/projects";
import { startProjectWithAdmission } from "../project-start-admission";
import { touchProjectLastEdited } from "../last-edited";
import { projectNetworkPolicyFromRunQuota } from "../network-policy";
import {
  type CodexAuthRuntime,
  logResolvedCodexAuthRuntime,
  redactCodexAuthRuntime,
  resolveCodexAuthRuntime,
  resolveSharedCodexHome,
  subscriptionRuntime,
} from "./codex-auth";
import {
  pullSubscriptionAuthFromRegistry,
  refreshSubscriptionAuthFromRegistry,
  syncSubscriptionAuthToRegistryIfChanged,
} from "./codex-auth-registry";
import { beginSiteFundedCodexTurn } from "./codex-site-metering";
import {
  startRestrictedCodexEgressProxySession,
  type RestrictedCodexEgressProxySession,
} from "./restricted-egress-proxy";
import { PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME } from "./codex-runtime-paths";
import type {
  CodexSiteFundedTurnRequest,
  CodexSiteFundedTurnRuntime,
} from "@cocalc/ai/acp";
import type { AcpChatContext } from "@cocalc/conat/ai/acp/types";
import type { CocalcConnectorTurnRef } from "@cocalc/conat/hub/api/agent";

const logger = getLogger("project-host:codex-project");
// Reusing long-lived Codex rootfs containers has proven flaky on some hosts:
// fresh containers work, then later turns can hang with broken networking.
// Keep the lease mechanism so a running turn keeps its container, but default
// to recreating the container as soon as the turn exits.
const CONTAINER_TTL_MS = Math.max(
  0,
  Number(process.env.COCALC_CODEX_PROJECT_TTL_MS ?? 0),
);
const CONTAINER_SETUP_TIMEOUT_MS = Math.max(
  10_000,
  Number(process.env.COCALC_CODEX_CONTAINER_SETUP_TIMEOUT_MS ?? 30_000),
);
const PODMAN_TIMEOUT_MS = Math.max(
  5_000,
  Number(process.env.COCALC_CODEX_PODMAN_TIMEOUT_MS ?? 45_000),
);
const PROJECT_START_TIMEOUT_MS = Math.max(
  10_000,
  // Recovered hosts may spend up to 120 seconds waiting for boot-time cgroup
  // reconciliation before project startup can proceed.
  Number(process.env.COCALC_CODEX_PROJECT_START_TIMEOUT_MS ?? 180_000),
);
const PROJECT_START_POLL_MS = Math.max(
  100,
  Number(process.env.COCALC_CODEX_PROJECT_START_POLL_MS ?? 500),
);
const PROJECT_CLI_TOKEN_REFRESH_MS = 4 * 60_000;
const PROJECT_CLI_TOKEN_RETRY_MS = 15_000;
const PROJECT_CLI_TOKEN_DEFAULT_TTL_MS = 10 * 60_000;
const PROJECT_CLI_TOKEN_ROTATION_RETRY_DELAYS_MS = [100, 500] as const;

type ContainerInfo = {
  name: string;
  rootfs: string;
  codexPath: string;
  home: string;
  scratch?: string;
};

export type OptionalBindMount = {
  source: string;
  target: string;
  readOnly?: boolean;
};

const BUILTIN_LAUNCHPAD_SKILLS = ["cocalc"] as const;

const OPENAI_PROVIDER_BASE_URL = "https://api.openai.com/v1";
const API_KEY_PROVIDER_ID = "cocalc-openai-api-key";
const EPHEMERAL_AUTH_STORE_CONFIG = 'cli_auth_credentials_store="ephemeral"';
const RESPECT_SYSTEM_PROXY_CONFIG = "features.respect_system_proxy=true";
const PROJECT_RUNTIME_HOME = DEFAULT_PROJECT_RUNTIME_HOME;
const PROJECT_RUNTIME_CODEX_HOME = join(PROJECT_RUNTIME_HOME, ".codex");
// Security-critical: app-server must be exec'd via the exact trusted Codex
// binary we installed into the project runtime image. Do not resolve this via
// PATH or any user-controlled fallback, since that could let a project replace
// the binary and capture site- or account-managed credentials. The override is
// intentionally named DANGEROUS because it is only for host-admin debugging.
function getProjectRuntimeCodexPath(): string {
  return (
    process.env.COCALC_DANGEROUS_PROJECT_RUNTIME_CODEX_PATH_OVERRIDE ??
    "/opt/cocalc/bin2/codex"
  );
}

function getProjectRuntimeCliPath(): string {
  return (
    process.env.COCALC_DANGEROUS_PROJECT_RUNTIME_CLI_PATH_OVERRIDE ??
    "/opt/cocalc/bin2/cocalc"
  );
}

function getProjectRuntimeCliCommand(): string {
  const override =
    `${process.env.COCALC_DANGEROUS_PROJECT_RUNTIME_CLI_CMD_OVERRIDE ?? ""}`.trim();
  if (override) return override;
  return '"/opt/cocalc/bin/node" "/opt/cocalc/bin2/cocalc-cli.js"';
}

function isLoopbackHostname(hostname: string): boolean {
  const host = `${hostname ?? ""}`.trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function normalizeApiUrl(
  raw: string,
  { rewriteLoopbackHost }: { rewriteLoopbackHost: boolean },
): string | undefined {
  const trimmed = `${raw ?? ""}`.trim();
  if (!trimmed) return;
  try {
    const parsed = new URL(trimmed);
    if (rewriteLoopbackHost && isLoopbackHostname(parsed.hostname)) {
      parsed.hostname = "host.containers.internal";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return trimmed;
  }
}

function normalizeProjectRuntimePath(pathValue?: string): string {
  const seen = new Set<string>();
  const ordered = [
    `${PROJECT_RUNTIME_HOME}/.local/bin`,
    "/opt/cocalc/bin",
    "/opt/cocalc/bin2",
    "/opt/cocalc-cli/bin",
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
    ...`${pathValue ?? ""}`
      .split(":")
      .map((part) => part.trim())
      .filter(Boolean),
  ];
  const normalized: string[] = [];
  for (const part of ordered) {
    if (seen.has(part)) continue;
    seen.add(part);
    normalized.push(part);
  }
  return normalized.join(":");
}

function normalizeProjectRuntimeCwd(cwd?: string): string {
  const trimmed = `${cwd ?? ""}`.trim();
  if (!trimmed) return PROJECT_RUNTIME_HOME;
  const runtimeRelative = projectRuntimeHomeRelativePath(trimmed);
  if (runtimeRelative != null) {
    return runtimeRelative
      ? join(PROJECT_RUNTIME_HOME, runtimeRelative)
      : PROJECT_RUNTIME_HOME;
  }
  if (trimmed.startsWith("/")) return trimmed;
  return join(PROJECT_RUNTIME_HOME, trimmed);
}

function getCodexProviderStreamIdleTimeoutMs(): number {
  return Math.max(
    60_000,
    Number(
      process.env.COCALC_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS ?? 30 * 60_000,
    ),
  );
}

function getCodexProviderWebsocketConnectTimeoutMs(): number {
  return Math.max(
    5_000,
    Number(
      process.env.COCALC_CODEX_PROVIDER_WEBSOCKET_CONNECT_TIMEOUT_MS ?? 60_000,
    ),
  );
}

function getManagedOpenAiProviderArgs(
  authRuntime: CodexAuthRuntime,
  fundedProvider?: {
    baseUrl: string;
    contextWindowTokens: number;
    autoCompactTokenLimit: number;
  },
): string[] | undefined {
  const streamIdleTimeoutMs = getCodexProviderStreamIdleTimeoutMs();
  const websocketConnectTimeoutMs = getCodexProviderWebsocketConnectTimeoutMs();
  if (
    fundedProvider != null ||
    authRuntime.source === "project-api-key" ||
    authRuntime.source === "account-api-key" ||
    authRuntime.source === "site-api-key"
  ) {
    const args = [
      "--config",
      `model_providers.${API_KEY_PROVIDER_ID}={name="OpenAI",base_url="${fundedProvider?.baseUrl ?? OPENAI_PROVIDER_BASE_URL}",env_key="OPENAI_API_KEY",wire_api="responses",requires_openai_auth=false,supports_websockets=${fundedProvider ? "false" : "true"},stream_idle_timeout_ms=${streamIdleTimeoutMs},websocket_connect_timeout_ms=${websocketConnectTimeoutMs}}`,
      "--config",
      `model_provider="${API_KEY_PROVIDER_ID}"`,
    ];
    if (fundedProvider) {
      // Hosted search has separate fees that the included-turn meter does not
      // account for. Do not advertise a tool the funded proxy must reject.
      args.push(
        "--config",
        'web_search="disabled"',
        "--config",
        `model_context_window=${fundedProvider.contextWindowTokens}`,
        "--config",
        `model_auto_compact_token_limit=${fundedProvider.autoCompactTokenLimit}`,
        "--config",
        'model_auto_compact_token_limit_scope="total"',
      );
    }
    return args;
  }
  return;
}

export function applyProjectRuntimeCliEnv(
  env: Record<string, string>,
  accountId?: string,
): void {
  env.COCALC_CLI_BIN = getProjectRuntimeCliPath();
  env.COCALC_CLI_CMD = getProjectRuntimeCliCommand();
  env.COCALC_CLI_AGENT_MODE = "1";
  env.COCALC_PROFILE = "_env";
  env.COCALC_API_RELAY = "1";
  env.COCALC_API_RELAY_HUB_URL = resolveProjectRuntimeApiUrl();
  if (accountId?.trim()) {
    env.COCALC_ACCOUNT_ID = accountId.trim();
  }
  env.PATH = normalizeProjectRuntimePath(env.PATH);
}

function shouldProtectResolvedRuntimeEnv({
  key,
  value,
  env,
}: {
  key: string;
  value: string;
  env: Record<string, string>;
}): boolean {
  if (
    key !== "COCALC_BEARER_TOKEN" &&
    key !== "COCALC_BEARER_TOKEN_FILE" &&
    key !== "COCALC_AGENT_TOKEN" &&
    key !== "COCALC_AGENT_TOKEN_FILE" &&
    key !== "COCALC_ACCOUNT_ID"
  ) {
    return false;
  }
  return !!env[key]?.trim() && env[key] !== value;
}

export function resolveProjectRuntimeApiUrl(explicit?: string): string {
  const masterConat =
    `${resolveProjectHostPreferredMasterConatServer() ?? ""}`.trim();
  const hostConfigured =
    `${process.env.COCALC_API_URL ?? process.env.BASE_URL ?? ""}`.trim();
  return (
    normalizeApiUrl(process.env.COCALC_SITE_URL ?? "", {
      rewriteLoopbackHost: true,
    }) ??
    normalizeApiUrl(masterConat, { rewriteLoopbackHost: true }) ??
    normalizeApiUrl(hostConfigured, { rewriteLoopbackHost: true }) ??
    normalizeApiUrl(explicit ?? "", { rewriteLoopbackHost: true }) ??
    `http://host.containers.internal:${`${process.env.HUB_PORT ?? process.env.PORT ?? "9100"}`.trim() || "9100"}`
  );
}

// Throws where Codex can't run in the project's container: an invalid mode
// (SideLaunchUnavailableError). A separate host runs it there, under the
// project's ids.
function refuseCodexOffKeepId(projectId: string): void {
  execLaunchPolicy(projectContainerName(projectId), {
    userArgs: ["-u", CODEX_EXEC_USER],
    feature: "codex",
  });
}

// The user Codex execs run as (inside the container's own map).
const CODEX_EXEC_USER = `${DEFAULT_PROJECT_RUNTIME_UID}:${DEFAULT_PROJECT_RUNTIME_GID}`;

function projectContainerName(projectId: string): string {
  return `project-${projectId}`;
}

function codexContainerName(projectId: string, contextId: string): string {
  return `codex-${projectId}-${contextId.slice(0, 12)}`;
}

function leaseKey(projectId: string, contextId: string): string {
  return `${projectId}:${contextId}`;
}

function parseLeaseKey(key: string): { projectId: string; contextId: string } {
  const i = key.indexOf(":");
  if (i === -1) {
    return { projectId: key, contextId: "shared-home" };
  }
  return { projectId: key.slice(0, i), contextId: key.slice(i + 1) };
}

function shouldForceEphemeralAppServerAuthStorage(
  authRuntime: CodexAuthRuntime,
): boolean {
  switch (authRuntime.source) {
    case "subscription":
    case "project-api-key":
    case "account-api-key":
    case "site-api-key":
      return true;
    case "shared-home":
      return false;
  }
}

async function removeIsolatedCodexHome(hostPath?: string): Promise<void> {
  if (!hostPath) return;
  try {
    await fs.rm(hostPath, { recursive: true, force: true });
  } catch (err) {
    logger.debug("codex project: failed removing isolated Codex home", {
      hostPath,
      err: `${err}`,
    });
  }
}

async function scrubBrokenProjectCodexAuthArtifacts(
  projectHome: string,
  authRuntime: CodexAuthRuntime,
): Promise<void> {
  if (!shouldForceEphemeralAppServerAuthStorage(authRuntime)) return;
  const codexHome = join(projectHome, ".codex");
  let projectHomeStat;
  try {
    projectHomeStat = await fs.stat(projectHome);
  } catch {
    return;
  }
  for (const name of ["auth.json", "config.toml"]) {
    const filePath = join(codexHome, name);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const mismatchedOwner =
      stat.uid !== projectHomeStat.uid || stat.gid !== projectHomeStat.gid;
    const unreadableByOwner = (stat.mode & 0o400) === 0;
    const emptyPlaceholder = stat.size === 0;
    if (!(mismatchedOwner || unreadableByOwner || emptyPlaceholder)) {
      continue;
    }
    try {
      await fs.unlink(filePath);
      logger.info("codex project runtime: removed broken local auth artifact", {
        projectHome,
        filePath,
        auth: redactCodexAuthRuntime(authRuntime),
        size: stat.size,
        uid: stat.uid,
        gid: stat.gid,
        mode: stat.mode & 0o777,
      });
    } catch (err) {
      logger.warn(
        "codex project runtime: failed removing local auth artifact",
        {
          projectHome,
          filePath,
          auth: redactCodexAuthRuntime(authRuntime),
          err: `${err}`,
        },
      );
    }
  }
}

// Environment variables that hold a credential, or the path to one. This is
// the one list for both passing env to podman and redacting it from logs.
const CREDENTIAL_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PROXY)/i;

// Adds `-e` options for env to args and returns the environment to spawn
// podman with. Every host user can read a process's argv, so credentials go
// by name only (`-e NAME` without a value): podman reads the value from its
// own environment, which only the same uid can read.
export function pushPodmanEnv(
  args: string[],
  env: Record<string, string>,
): NodeJS.ProcessEnv {
  const spawnEnv = podmanEnv();
  for (const key in env) {
    if (CREDENTIAL_ENV_NAME.test(key)) {
      args.push("-e", key);
      spawnEnv[key] = env[key];
    } else {
      args.push("-e", `${key}=${env[key]}`);
    }
  }
  return spawnEnv;
}

function redactPodmanArgs(args: string[]): string {
  const redacted = [...args];
  for (let i = 0; i < redacted.length - 1; i++) {
    if (redacted[i] !== "-e") continue;
    const raw = redacted[i + 1];
    const j = raw.indexOf("=");
    if (j === -1) continue;
    const key = raw.slice(0, j);
    if (CREDENTIAL_ENV_NAME.test(key)) {
      redacted[i + 1] = `${key}=***`;
    }
  }
  return argsJoin(redacted);
}

function projectNeedsRestrictedCodexEgress(projectId: string): boolean {
  return (
    projectNetworkPolicyFromRunQuota(getProject(projectId)?.run_quota) ===
    "disabled"
  );
}

async function addRestrictedCodexEgress({
  projectId,
  execEnv,
}: {
  projectId: string;
  execEnv: Record<string, string>;
}): Promise<RestrictedCodexEgressProxySession | undefined> {
  if (!projectNeedsRestrictedCodexEgress(projectId)) return;
  const session = await startRestrictedCodexEgressProxySession();
  execEnv.HTTPS_PROXY = session.proxyUrl;
  execEnv.https_proxy = session.proxyUrl;
  return session;
}

async function resolveProjectCliBearer({
  projectId,
  accountId,
  currentEnv,
}: {
  projectId: string;
  accountId?: string;
  currentEnv?: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const resolvedAccountId =
    `${accountId ?? ""}`.trim() ||
    `${currentEnv?.COCALC_ACCOUNT_ID ?? ""}`.trim();
  if (projectId.trim() && resolvedAccountId) {
    const issued = await issueProjectCliBearer({
      projectId,
      accountId: resolvedAccountId,
    });
    if (issued) return issued.token;
  }
  const existing =
    `${currentEnv?.COCALC_BEARER_TOKEN ?? ""}`.trim() ||
    `${currentEnv?.COCALC_AGENT_TOKEN ?? ""}`.trim();
  return existing || undefined;
}

type ProjectCliBearer = {
  token: string;
  expiresAt: number;
};

async function requestProjectCliBearer({
  projectId,
  accountId,
  sessionId,
}: {
  projectId: string;
  accountId: string;
  sessionId?: string;
}): Promise<ProjectCliBearer> {
  const issueAgentToken = hubApi.hosts?.issueProjectHostAgentAuthToken;
  if (typeof issueAgentToken !== "function") {
    throw new Error("project-host agent token API is unavailable");
  }
  const issued = await issueAgentToken({
    account_id: accountId,
    project_id: projectId,
    ...(sessionId ? { session_id: sessionId } : {}),
  });
  const token = `${issued?.token ?? ""}`.trim();
  if (!token) {
    throw new Error("project-host agent token API returned an empty token");
  }
  const expiresAt = Number(issued?.expires_at);
  return {
    token,
    expiresAt:
      Number.isFinite(expiresAt) && expiresAt > Date.now()
        ? expiresAt
        : Date.now() + PROJECT_CLI_TOKEN_DEFAULT_TTL_MS,
  };
}

async function issueProjectCliBearer(
  opts: Parameters<typeof requestProjectCliBearer>[0],
): Promise<ProjectCliBearer | undefined> {
  try {
    return await requestProjectCliBearer(opts);
  } catch (err) {
    logger.debug("codex project: failed to issue project-host agent token", {
      projectId: opts.projectId,
      accountId: opts.accountId,
      err: `${err}`,
    });
    return;
  }
}

function isTransientProjectCliTokenError(err: unknown): boolean {
  const code = `${(err as { code?: unknown } | null)?.code ?? ""}`
    .trim()
    .toLowerCase();
  if (["408", "429", "500", "502", "503", "504"].includes(code)) {
    return true;
  }
  const message = `${(err as { message?: unknown } | null)?.message ?? err}`
    .trim()
    .toLowerCase();
  return [
    "timeout",
    "timed out",
    "connection closed",
    "connection unavailable",
    "disconnected",
    "no responders",
    "temporarily unavailable",
    "transporterror",
  ].some((needle) => message.includes(needle));
}

async function rotateProjectCliBearerWithRetry(
  opts: Parameters<typeof requestProjectCliBearer>[0],
): Promise<ProjectCliBearer | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestProjectCliBearer(opts);
    } catch (err) {
      const retryDelay = PROJECT_CLI_TOKEN_ROTATION_RETRY_DELAYS_MS[attempt];
      const retry = retryDelay != null && isTransientProjectCliTokenError(err);
      logger.debug("codex project: failed to rotate project-host agent token", {
        projectId: opts.projectId,
        accountId: opts.accountId,
        attempt: attempt + 1,
        retry,
        err: `${err}`,
      });
      if (!retry) return;
      await delay(retryDelay);
    }
  }
}

// After failed renewals of the gh/git/cf tokens, how soon to ask again. Later
// failures wait for the regular renewal, once a minute.
const CLI_CONNECTOR_RETRY_MS = [5_000, 10_000, 20_000];

export type ProjectCliTokenLease = {
  identityContainerPath?: string;
  connectorContainerPath?: string;
  hostPath: string;
  containerPath: string;
  setAgentSessionKey: (agentSessionKey: string) => Promise<void>;
  setConnectorKey: (secret: string) => Promise<void>;
  clearConnectorKey: () => Promise<void>;
  getAgentIdentity: () => { agent_id: string; run_id: string } | undefined;
  // Resolves to prompt context naming the CLI connectors this turn can use.
  beginConnectorTurn: (chat: AcpChatContext) => Promise<string | undefined>;
  endConnectorTurn: () => Promise<void>;
  // PATH wrappers and git helper for CLI connectors (gh, git, cf).
  applyCliConnectorEnv: (env: Record<string, string | undefined>) => void;
  close: () => Promise<void>;
};

// The host writes a runtime's private files (CLI tokens, an isolated Codex
// home) into the project's scratch volume. Without one they would go under
// the project's home, by paths whose directories the project controls: a
// symlinked ~/.local or ~/.cocalc would make the host create, chmod and write
// files wherever it points. Only the workspace runtime (COCALC_PROJECT_PATH)
// has no scratch, and there projects already run as the host's user, so the
// home is no worse. Anywhere else, refuse.
export function assertHostWritableRuntimeRoot(
  scratch: string | undefined,
  what: string,
): void {
  if (scratch || `${process.env.COCALC_PROJECT_PATH ?? ""}`.trim()) return;
  throw new Error(
    `${what}: the project has no scratch volume; refusing to write host runtime files under the project home`,
  );
}

export async function createProjectCliTokenLease({
  projectId,
  accountId,
  agentSessionKey,
  currentEnv,
  home,
  scratch,
  refreshMs,
}: {
  projectId: string;
  accountId?: string;
  agentSessionKey?: string;
  currentEnv?: NodeJS.ProcessEnv;
  home: string;
  scratch?: string;
  refreshMs?: number;
}): Promise<ProjectCliTokenLease | undefined> {
  const resolvedAccountId =
    `${accountId ?? ""}`.trim() ||
    `${currentEnv?.COCALC_ACCOUNT_ID ?? ""}`.trim();
  if (!projectId.trim() || !resolvedAccountId) return;

  let sessionId = projectCliSessionId(agentSessionKey);
  const issued = await issueProjectCliBearer({
    projectId,
    accountId: resolvedAccountId,
    sessionId,
  });
  const fallbackToken =
    `${currentEnv?.COCALC_BEARER_TOKEN ?? ""}`.trim() ||
    `${currentEnv?.COCALC_AGENT_TOKEN ?? ""}`.trim();
  const initialToken = issued?.token || fallbackToken;
  if (!initialToken) return;
  assertHostWritableRuntimeRoot(scratch, "CLI token lease");

  const leaseName = `.cocalc-agent-${randomUUID()}`;
  const relativeHomeParts = [".local", "share", "cocalc", "runtime", leaseName];
  const relativeHomeDir = join(...relativeHomeParts);
  // The lease lives in the project's scratch (or home), whose every component
  // the project can swap for a symlink at any moment: all of its files are
  // made, written and removed through BeneathDir, anchored at that trusted
  // root, which refuses symlinks instead of following them.
  const leaseDir = new BeneathDir(
    scratch ?? home,
    scratch ? leaseName : relativeHomeDir,
  );
  const hostDir = leaseDir.hostPath;
  const containerDir = scratch
    ? join("/tmp", leaseName)
    : join(PROJECT_RUNTIME_HOME, relativeHomeDir);
  const hostPath = join(hostDir, "token");
  const containerPath = join(containerDir, "token");
  const connectorContainerPath = join(containerDir, "connector-key");

  leaseDir.mkdir(0o700);
  // Connectors are entirely dormant unless the site set one up.
  const cliConnectors = await siteCliConnectors(hubApi.system?.getCustomize);
  const cliActive = cliConnectors.length > 0;
  if (cliActive) await writeCliConnectorTools(leaseDir, cliConnectors);
  const sweepStaleTokens = () =>
    sweepStaleCliConnectorTokens({
      runtimeDir: new BeneathDir(
        scratch ?? home,
        scratch ? "" : join(...relativeHomeParts.slice(0, -1)),
      ),
      ownLeaseName: leaseName,
    }).catch((err) =>
      logger.warn("could not sweep stale CLI connector tokens", {
        projectId,
        err: `${err}`,
      }),
    );
  void sweepStaleTokens();

  const writeToken = async (token: string): Promise<void> => {
    leaseDir.writeFile("token", `${token}\n`, 0o600);
  };
  await writeToken(initialToken);
  const { createAgentIdentityLease } = await import("./agent-identity-lease");
  let identityLease: Awaited<ReturnType<typeof createAgentIdentityLease>>;
  let closed = false;
  let connectorTurn:
    | {
        agent_id: string;
        run_id: string;
        turn_id: string;
        turn_ref: CocalcConnectorTurnRef;
        idempotency_key: string;
        secret: string;
        stillCurrent: () => boolean;
      }
    | undefined;
  let connectorTimer: NodeJS.Timeout | undefined;
  let connectorGeneration = 0;
  let connectorOperation: Promise<void> = Promise.resolve();
  const queueConnectorOperation = (operation: () => Promise<void>) => {
    const pending = connectorOperation.catch(() => undefined).then(operation);
    connectorOperation = pending;
    return pending;
  };
  const clearConnectorKey = () =>
    queueConnectorOperation(async () => {
      leaseDir.unlink("connector-key");
    });
  const setConnectorKey = (secret: string, stillCurrent = () => true) =>
    queueConnectorOperation(async () => {
      if (closed || !identityLease || !stillCurrent()) {
        throw new Error("native agent connector runtime is unavailable");
      }
      if (!secret || secret.length > 4096 || /\s/.test(secret)) {
        throw new Error("invalid managed connector credential");
      }
      leaseDir.writeFile("connector-key", `${secret}\n`, 0o600);
    });
  // CLI connector tokens (gh, cf) for the current turn. The hub rechecks the
  // grants and the live turn on every renewal; a token it no longer returns
  // is removed at once.
  let cliTimer: NodeJS.Timeout | undefined;
  let cliRetryTimer: NodeJS.Timeout | undefined;
  const stopCliRenewal = () => {
    if (cliTimer) clearInterval(cliTimer);
    if (cliRetryTimer) clearTimeout(cliRetryTimer);
    cliTimer = cliRetryTimer = undefined;
  };
  let cliTokens: CliConnectorTurnToken[] = [];
  // This turn should have CLI tokens but the host could not get them.
  let cliUnavailable = false;
  const setCliTokens = (
    tokens: CliConnectorTurnToken[],
    stillCurrent = () => true,
    // The connectors this turn started with: one that has no token now was
    // lost during the turn, and its wrappers say so.
    expected: readonly CliConnector[] = [],
    renewing = true,
  ) =>
    queueConnectorOperation(async () => {
      // A late answer of an earlier turn: the files are not its own any more.
      // endConnectorTurn already removed its tokens, whatever happens here.
      if (!stillCurrent()) return;
      if (closed) {
        tokens = [];
        expected = [];
      }
      // Fail closed: the prompt names only connectors whose files were all
      // written; any failure leaves no token files at all.
      cliTokens = [];
      await syncCliConnectorTokens(leaseDir, tokens, expected, renewing);
      cliTokens = tokens;
    });
  const beginCliTurn = async (
    request: Parameters<typeof hubApi.agent.beginCliConnectorTurn>[0],
    stillCurrent: () => boolean,
  ): Promise<void> => {
    const tokens = await hubApi.agent.beginCliConnectorTurn(request);
    await setCliTokens(tokens ?? [], stillCurrent);
    if (!tokens?.length || closed || !stillCurrent()) return;
    const expected = tokens.map(({ connector }) => connector);
    let renewalPending = false;
    let failures = 0;
    const renew = () => {
      if (closed || renewalPending || !stillCurrent()) return;
      // This attempt replaces a retry that is still waiting.
      if (cliRetryTimer) clearTimeout(cliRetryTimer);
      cliRetryTimer = undefined;
      // The agent's identity run can be replaced during a long turn (after a
      // gap that let it expire), and the hub only accepts a live run. Renew
      // under the current run, but only for the same agent.
      const identity = identityLease?.currentRun;
      if (!identity || identity.agent_id !== request.agent_id) {
        stopCliRenewal();
        void setCliTokens([], stillCurrent, expected, false).catch((error) =>
          logger.error("CLI connector tokens could not be removed", {
            projectId,
            err: `${error}`,
          }),
        );
        return;
      }
      renewalPending = true;
      void hubApi.agent
        .beginCliConnectorTurn({ ...request, run_id: identity.run_id })
        .then(async (next) => {
          await setCliTokens(next ?? [], stillCurrent, expected);
          failures = 0;
        })
        .catch(async (error) => {
          if (!stillCurrent()) return;
          // Any failure removes the tokens: the hub could not confirm the
          // grant is still on. The next successful renewal restores them.
          logger.warn("CLI connector renewal failed", {
            projectId,
            err: `${error}`,
          });
          // Ask again soon: most failures are brief (a busy hub or host), and
          // gh and git are signed out until a renewal succeeds.
          const delay = CLI_CONNECTOR_RETRY_MS[failures++];
          if (delay && !closed) {
            cliRetryTimer = setTimeout(renew, delay);
            cliRetryTimer.unref();
          }
          await setCliTokens([], stillCurrent, expected);
          // An expired run is replaced on the identity's next refresh; do it
          // now, so the next renewal can use the new run.
          void prepareIdentity().catch(() => undefined);
        })
        .catch((error) =>
          logger.error("CLI connector tokens could not be removed", {
            projectId,
            err: `${error}`,
          }),
        )
        .finally(() => {
          renewalPending = false;
        });
    };
    cliTimer = setInterval(() => {
      if (!closed && stillCurrent()) void sweepStaleTokens();
      renew();
    }, 60_000);
    cliTimer.unref();
  };
  const endConnectorTurn = async (): Promise<void> => {
    ++connectorGeneration;
    stopCliRenewal();
    await Promise.all([setCliTokens([]), endManagedConnectorTurn()]);
  };
  // Ends only the managed CoCalc connector. The agent's turn, and its gh, git
  // and cf tokens, which the hub grants and renews separately, go on.
  const endManagedConnectorTurn = async (): Promise<void> => {
    if (connectorTimer) clearInterval(connectorTimer);
    connectorTimer = undefined;
    const active = connectorTurn;
    connectorTurn = undefined;
    await clearConnectorKey();
    if (!active) return;
    await hubApi.agent.endCocalcConnectorTurn({
      account_id: resolvedAccountId,
      agent_id: active.agent_id,
      source_project_id: projectId,
      run_id: active.run_id,
      turn_id: active.turn_id,
    });
  };
  // Agents otherwise guess the @name peers use for them (an identity's own
  // name and appearance differ from it), and sign messages wrongly.
  const networkSelfTurnContext = async (): Promise<string | undefined> => {
    const identity = identityLease?.currentRun;
    if (closed || !identity) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const self = await Promise.race([
        hubApi.agent.describeNetworkSelf({
          account_id: resolvedAccountId,
          agent_id: identity.agent_id,
          source_project_id: projectId,
          run_id: identity.run_id,
        }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 5_000);
        }),
      ]);
      return agentNetworkSelfContext(self);
    } catch (err) {
      logger.debug("agent network name unavailable for this turn", {
        projectId,
        err: `${err}`,
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const beginConnectorTurn = async (
    chat: AcpChatContext,
  ): Promise<string | undefined> => {
    await beginConnectorTurnCredentials(chat);
    const parts = [
      await networkSelfTurnContext(),
      cliConnectorTurnContext(cliTokens, cliUnavailable),
    ].filter(Boolean);
    return parts.length ? parts.join("\n") : undefined;
  };
  const beginConnectorTurnCredentials = async (
    chat: AcpChatContext,
  ): Promise<void> => {
    cliUnavailable = false;
    const ending = endConnectorTurn();
    const startGeneration = connectorGeneration;
    const stillCurrent = () => startGeneration === connectorGeneration;
    await ending;
    if (closed || !identityLease) return;
    if (!stillCurrent()) throw Error("connector turn was superseded");
    if (!chat.message_id || !chat.thread_id || !chat.message_date) {
      throw Error(
        "native ACP turn is missing its authenticated chat reference",
      );
    }
    const identity = identityLease.currentRun;
    const turn_ref = {
      chat_path: chat.path,
      message_date: chat.message_date,
      message_id: chat.message_id,
      thread_id: chat.thread_id,
    };
    const bytes = createHash("sha256")
      .update(
        `${projectId}\0${chat.path}\0${chat.message_date}\0${chat.message_id}`,
      )
      .digest()
      .subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    const idempotency_key = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (cliActive)
      try {
        await beginCliTurn(
          {
            account_id: resolvedAccountId,
            agent_id: identity.agent_id,
            source_project_id: projectId,
            run_id: identity.run_id,
            turn_ref,
          },
          stillCurrent,
        );
      } catch (error) {
        // The turn still runs; gh and cf just act without a connector token.
        logger.warn("CLI connector tokens unavailable for this turn", {
          projectId,
          err: `${error}`,
        });
        if (stillCurrent()) cliUnavailable = true;
      }
    const issued = await hubApi.agent.beginCocalcConnectorTurn({
      account_id: resolvedAccountId,
      agent_id: identity.agent_id,
      source_project_id: projectId,
      run_id: identity.run_id,
      idempotency_key,
      turn_ref,
    });
    if (!issued) return;
    try {
      await setConnectorKey(issued.secret, stillCurrent);
      if (closed || !stillCurrent())
        throw Error("connector turn was superseded");
    } catch (error) {
      await hubApi.agent
        .endCocalcConnectorTurn({
          account_id: resolvedAccountId,
          agent_id: identity.agent_id,
          source_project_id: projectId,
          run_id: identity.run_id,
          turn_id: issued.turn_id,
        })
        .catch(() => undefined);
      throw error;
    }
    connectorTurn = {
      agent_id: identity.agent_id,
      run_id: identity.run_id,
      turn_id: issued.turn_id,
      turn_ref,
      idempotency_key,
      secret: issued.secret,
      stillCurrent,
    };
    let renewalPending = false;
    connectorTimer = setInterval(() => {
      const active = connectorTurn;
      if (!active || closed || renewalPending) return;
      renewalPending = true;
      const identity = identityLease?.currentRun;
      const renewal =
        identity && identity.run_id !== active.run_id
          ? rebindConnectorTurn(active)
          : hubApi.agent
              .renewCocalcConnectorTurn({
                account_id: resolvedAccountId,
                agent_id: active.agent_id,
                source_project_id: projectId,
                run_id: active.run_id,
                turn_id: active.turn_id,
                turn_ref: active.turn_ref,
              })
              .then(async () => {
                if (connectorTurn === active && !closed) {
                  await setConnectorKey(
                    active.secret,
                    () => connectorTurn === active,
                  );
                }
              });
      void renewal
        .catch(async (error) => {
          logger.warn("managed CoCalc connector renewal failed", {
            projectId,
            err: `${error}`,
          });
          if (connectorTurn !== active) return;
          // The run may have expired during a gap: refresh the identity (which
          // replaces an expired run) and, if the run changed, issue the turn
          // again under it rather than ending it.
          await prepareIdentity().catch(() => undefined);
          if (
            connectorTurn === active &&
            identityLease?.currentRun.run_id !== active.run_id
          ) {
            await rebindConnectorTurn(active);
            return;
          }
          if (connectorTurn === active) {
            await endManagedConnectorTurn().catch((err) => {
              logger.warn("managed CoCalc connector revocation unconfirmed", {
                projectId,
                err: `${err}`,
              });
            });
          }
        })
        .catch((err) =>
          logger.warn("managed CoCalc connector could not be reissued", {
            projectId,
            err: `${err}`,
          }),
        )
        .finally(() => {
          renewalPending = false;
        });
    }, 60_000);
    connectorTimer.unref();
  };
  // A managed connector turn is bound to the identity run it was issued
  // under. When that run is replaced, end the old turn (under its own run)
  // and issue the same chat turn again under the current run. Fail closed:
  // the key file is removed first, nothing is issued unless the old turn was
  // ended, and only a newly issued key is written.
  const rebindConnectorTurn = async (
    active: NonNullable<typeof connectorTurn>,
  ): Promise<void> => {
    if (connectorTurn !== active) return;
    connectorTurn = undefined;
    await clearConnectorKey();
    await hubApi.agent
      .endCocalcConnectorTurn({
        account_id: resolvedAccountId,
        agent_id: active.agent_id,
        source_project_id: projectId,
        run_id: active.run_id,
        turn_id: active.turn_id,
      })
      .catch((err) => {
        logger.warn("managed CoCalc connector revocation unconfirmed", {
          projectId,
          err: `${err}`,
        });
        throw err;
      });
    // Read the run only now: it may have been replaced again meanwhile.
    const identity = identityLease?.currentRun;
    if (
      closed ||
      !active.stillCurrent() ||
      !identity ||
      identity.agent_id !== active.agent_id
    )
      return;
    const issued = await hubApi.agent.beginCocalcConnectorTurn({
      account_id: resolvedAccountId,
      agent_id: active.agent_id,
      source_project_id: projectId,
      run_id: identity.run_id,
      idempotency_key: active.idempotency_key,
      turn_ref: active.turn_ref,
    });
    if (!issued) return;
    const next = {
      ...active,
      run_id: identity.run_id,
      turn_id: issued.turn_id,
      secret: issued.secret,
    };
    try {
      if (closed || !active.stillCurrent() || connectorTurn)
        throw Error("connector turn was superseded");
      connectorTurn = next;
      await setConnectorKey(issued.secret, () => connectorTurn === next);
    } catch (error) {
      if (connectorTurn === next) connectorTurn = undefined;
      await hubApi.agent
        .endCocalcConnectorTurn({
          account_id: resolvedAccountId,
          agent_id: active.agent_id,
          source_project_id: projectId,
          run_id: identity.run_id,
          turn_id: issued.turn_id,
        })
        .catch(() => undefined);
      throw error;
    }
  };
  let identityPreparation: Promise<void> | undefined;
  const prepareIdentity = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (identityPreparation) return identityPreparation;
    identityPreparation = (async () => {
      if (identityLease) {
        await identityLease.refresh();
      } else {
        // Registration can happen after earlier turns in this same process.
        identityLease = await createAgentIdentityLease({
          api: hubApi.agent,
          projectId,
          accountId: resolvedAccountId,
          env: currentEnv,
          hostDir: leaseDir,
        });
      }
    })().finally(() => {
      identityPreparation = undefined;
    });
    return identityPreparation;
  };
  try {
    await prepareIdentity();
  } catch (error) {
    await leaseDir.rm();
    throw error;
  }

  let generation = 0;
  let timer: NodeJS.Timeout | undefined;
  let refreshPromise: Promise<void> | undefined;

  const scheduleRefresh = (expiresAt?: number, retry = false): void => {
    if (closed) return;
    const configuredDelay = Number(refreshMs);
    const delay =
      Number.isFinite(configuredDelay) && configuredDelay > 0
        ? configuredDelay
        : retry
          ? PROJECT_CLI_TOKEN_RETRY_MS
          : Math.max(
              30_000,
              Math.min(
                PROJECT_CLI_TOKEN_REFRESH_MS,
                Number(
                  expiresAt ?? Date.now() + PROJECT_CLI_TOKEN_DEFAULT_TTL_MS,
                ) -
                  Date.now() -
                  60_000,
              ),
            );
    timer = setTimeout(() => {
      refreshPromise = refresh();
    }, delay);
    timer.unref?.();
  };

  const refresh = async (): Promise<void> => {
    if (closed) return;
    const refreshGeneration = generation;
    const next = await issueProjectCliBearer({
      projectId,
      accountId: resolvedAccountId,
      sessionId,
    });
    if (closed || refreshGeneration !== generation) return;
    if (!next) {
      scheduleRefresh(undefined, true);
      return;
    }
    try {
      await writeToken(next.token);
      scheduleRefresh(next.expiresAt);
    } catch (err) {
      logger.warn("codex project: failed to rotate CLI agent token", {
        projectId,
        accountId: resolvedAccountId,
        err: `${err}`,
      });
      scheduleRefresh(undefined, true);
    }
  };

  scheduleRefresh(issued?.expiresAt);

  return {
    hostPath,
    containerPath,
    get identityContainerPath() {
      return identityLease ? join(containerDir, "identity.json") : undefined;
    },
    get connectorContainerPath() {
      return identityLease ? connectorContainerPath : undefined;
    },
    setConnectorKey,
    clearConnectorKey,
    getAgentIdentity: () => identityLease?.currentRun,
    beginConnectorTurn,
    endConnectorTurn,
    applyCliConnectorEnv: (env) => {
      if (cliActive) applyCliConnectorEnv(env, containerDir);
    },
    setAgentSessionKey: async (nextAgentSessionKey: string) => {
      const identityReady = prepareIdentity();
      await endConnectorTurn();
      await identityReady;
      const nextSessionId = projectCliSessionId(nextAgentSessionKey);
      if (closed || nextSessionId === sessionId) return;
      const setGeneration = ++generation;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await refreshPromise?.catch(() => undefined);
      if (closed || setGeneration !== generation) return;
      const next = await rotateProjectCliBearerWithRetry({
        projectId,
        accountId: resolvedAccountId,
        sessionId: nextSessionId,
      });
      if (closed || setGeneration !== generation) return;
      if (!next) {
        scheduleRefresh(undefined, true);
        throw new Error("unable to rotate the project-scoped agent token");
      }
      await writeToken(next.token);
      sessionId = nextSessionId;
      scheduleRefresh(next.expiresAt);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      // The bearer goes first, before anything below that may wait on the
      // hub: no refresh writes once closed is set, so it stays gone.
      try {
        leaseDir.unlink("token");
      } catch {}
      await refreshPromise?.catch(() => undefined);
      await endConnectorTurn().catch((err) => {
        logger.warn("managed CoCalc connector revocation unconfirmed", {
          projectId,
          err: `${err}`,
        });
      });
      await connectorOperation.catch(() => undefined);
      await identityPreparation?.catch(() => undefined);
      await identityLease?.close();
      await leaseDir.rm();
    },
  };
}

function projectCliSessionId(agentSessionKey?: string): string {
  const key = `${agentSessionKey ?? ""}`.trim();
  if (!key) return randomUUID();
  const bytes = createHash("sha256")
    .update("cocalc-project-cli-session\0")
    .update(key)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function getOptionalCertMounts(): Promise<{
  mounts: OptionalBindMount[];
  env: Record<string, string>;
}> {
  // Codex device auth uses TLS calls to auth.openai.com. Some project rootfs
  // images are missing a CA bundle, so we bind host certs when available.
  const certDir = "/etc/ssl/certs";
  const certFile = join(certDir, "ca-certificates.crt");
  try {
    const [dirStat, fileStat] = await Promise.all([
      fs.stat(certDir),
      fs.stat(certFile),
    ]);
    if (dirStat.isDirectory() && fileStat.isFile()) {
      return {
        mounts: [{ source: certDir, target: certDir, readOnly: true }],
        env: {
          SSL_CERT_FILE: certFile,
          SSL_CERT_DIR: certDir,
        },
      };
    }
  } catch {
    // no host CA bundle found -- continue without extra mounts
  }
  return { mounts: [], env: {} };
}

async function resolvePackagedSkillsRoot(
  explicitRoot?: string,
): Promise<string> {
  const runtimeEntryDir = require.main?.filename
    ? dirname(require.main.filename)
    : undefined;
  const candidates = explicitRoot
    ? [explicitRoot]
    : [
        // Compiled package and NCC: skills are beside codex/ or bundle/.
        join(__dirname, "..", "skills"),
        ...(runtimeEntryDir
          ? [
              join(runtimeEntryDir, "..", "skills"),
              join(runtimeEntryDir, "..", "dist", "skills"),
            ]
          : []),
        // Flat package/bundle fallback.
        join(__dirname, "skills"),
        // NCC bundle: bundle or main -> sibling dist/skills.
        join(__dirname, "..", "dist", "skills"),
        // Source execution and tests: project-host/codex -> cli/skills.
        join(__dirname, "..", "..", "cli", "skills"),
      ];
  for (const candidate of candidates) {
    try {
      const manifests = await Promise.all(
        BUILTIN_LAUNCHPAD_SKILLS.map((skillName) =>
          fs.stat(join(candidate, skillName, "SKILL.md")),
        ),
      );
      if (manifests.every((stat) => stat.isFile())) {
        return candidate;
      }
    } catch {
      // Try the next layout used by source, package, or NCC execution.
    }
  }
  throw new Error(
    `CoCalc project-host artifact is missing canonical skills (${candidates.join(", ")})`,
  );
}

export async function getBuiltinLaunchpadSkillMounts(
  projectHome: string,
  packagedSkillsRoot?: string,
): Promise<OptionalBindMount[]> {
  const skillsRoot = await resolvePackagedSkillsRoot(packagedSkillsRoot);

  // Best effort: the project home mount may already provide this path.
  await ensureDirectoryBeneath(projectHome, [".codex", "skills"]);

  const mounts: OptionalBindMount[] = [];
  for (const skillName of BUILTIN_LAUNCHPAD_SKILLS) {
    const source = join(skillsRoot, skillName);
    if (await hasProjectSkill(projectHome, [".codex", "skills", skillName]))
      continue;
    mounts.push({
      source,
      target: join(PROJECT_RUNTIME_CODEX_HOME, "skills", skillName),
      readOnly: true,
    });
  }
  return mounts;
}

/**
 * Walk `parts` beneath `root` (the project's home: ours, not the project's)
 * without following any symlink the project controls, even one swapped in
 * mid-walk: each directory is opened with O_NOFOLLOW and the next name is
 * resolved relative to that open directory (/proc/self/fd/N/name), never by
 * a path that crosses project-controlled components again. Calls `last` with
 * the path of the final component, relative to its open parent.
 */
async function withParentBeneath<T>(
  root: string,
  parts: string[],
  last: (path: string) => Promise<T>,
  { create = false }: { create?: boolean } = {},
): Promise<T> {
  const flags =
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
  let dir = await fs.open(root, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    for (const part of parts.slice(0, -1)) {
      const at = `/proc/self/fd/${dir.fd}/${part}`;
      if (create) {
        // mkdir never follows a symlink in its last component.
        await fs.mkdir(at, { mode: 0o700 }).catch((err) => {
          if (err?.code !== "EEXIST") throw err;
        });
      }
      const next = await fs.open(at, flags);
      await dir.close();
      dir = next;
    }
    return await last(`/proc/self/fd/${dir.fd}/${parts[parts.length - 1]}`);
  } finally {
    await dir.close().catch(() => {});
  }
}

/**
 * Create (if needed) a real directory beneath `root` (the project's home or
 * scratch), never through a symlink the project controls; throws if that is
 * not possible (a symlink on the way, or the leaf is one).
 */
export async function makeDirectoryBeneath(
  root: string,
  parts: string[],
): Promise<void> {
  await withParentBeneath(
    root,
    parts,
    async (path) => {
      await fs.mkdir(path, { mode: 0o700 }).catch((err) => {
        if (err?.code !== "EEXIST") throw err;
      });
      // A real directory, not a symlink planted in its place.
      await (
        await fs.open(
          path,
          fsConstants.O_RDONLY |
            fsConstants.O_DIRECTORY |
            fsConstants.O_NOFOLLOW,
        )
      ).close();
    },
    { create: true },
  );
}

/** Best effort, as before: a symlink anywhere is simply left alone. */
async function ensureDirectoryBeneath(
  root: string,
  parts: string[],
): Promise<void> {
  await makeDirectoryBeneath(root, parts).catch(() => {});
}

/**
 * A project overrides a packaged skill only with a real one: a regular
 * SKILL.md in real directories of its home. Mounting the packaged skill
 * leaves its (empty) mount point there, and that must not count, or the
 * skill would mount only on the first start. A symlink anywhere on the way
 * is not an override, and is never followed: whether the mount appears must
 * not tell the project anything about host paths.
 */
async function hasProjectSkill(
  projectHome: string,
  parts: string[],
): Promise<boolean> {
  try {
    return await withParentBeneath(
      projectHome,
      [...parts, "SKILL.md"],
      async (path) => (await fs.lstat(path)).isFile(),
    );
  } catch {
    // Missing, unreadable or not verifiable: the packaged skill.
    return false;
  }
}

function truncateForLog(value: string | undefined, max = 500): string {
  if (!value) return "";
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

async function resolveAppServerLoginHint(
  authRuntime: CodexAuthRuntime,
): Promise<CodexAppServerLoginHint | undefined> {
  const apiKey = authRuntime.env.OPENAI_API_KEY?.trim();
  if (
    apiKey &&
    (authRuntime.source === "project-api-key" ||
      authRuntime.source === "account-api-key" ||
      authRuntime.source === "site-api-key")
  ) {
    return {
      type: "apiKey",
      apiKey,
    };
  }
  const codexHome =
    authRuntime.codexHome ??
    (authRuntime.source === "shared-home"
      ? resolveSharedCodexHome()
      : undefined);
  if (!codexHome) return undefined;
  try {
    const raw = await fs.readFile(join(codexHome, "auth.json"), "utf8");
    return codexAuthJsonToAppServerLogin(raw);
  } catch {
    return undefined;
  }
}

function createAppServerRequestHandler({
  projectId,
  accountId,
  authRuntime,
  appServerLogin,
}: {
  projectId: string;
  accountId?: string;
  authRuntime: CodexAuthRuntime;
  appServerLogin?: CodexAppServerLoginHint;
}): CodexAppServerRequestHandler {
  let lastAccessToken =
    appServerLogin?.type === "chatgptAuthTokens"
      ? appServerLogin.accessToken
      : undefined;
  return async (request: CodexAppServerRequest) => {
    switch (request.method) {
      case "account/chatgptAuthTokens/refresh": {
        if (
          authRuntime.source !== "subscription" ||
          !accountId ||
          !authRuntime.codexHome ||
          !lastAccessToken
        ) {
          throw new Error(
            `chatgptAuthTokens refresh is not available for auth source ${authRuntime.source}`,
          );
        }
        let refreshed = await resolveAppServerLoginHint(authRuntime);
        if (
          refreshed?.type !== "chatgptAuthTokens" ||
          refreshed.accessToken === lastAccessToken
        ) {
          await refreshSubscriptionAuthFromRegistry({
            projectId,
            accountId,
            credentialId: authRuntime.credentialId,
            codexHome: authRuntime.codexHome,
            previousAccessTokenHash: createHash("sha256")
              .update(lastAccessToken)
              .digest("hex"),
          });
          refreshed = await resolveAppServerLoginHint(authRuntime);
        }
        if (refreshed?.type !== "chatgptAuthTokens") {
          throw new Error(
            "ChatGPT sign-in refresh returned no usable credential. Sign in again with ChatGPT in CoCalc.",
          );
        }
        if (refreshed.accessToken === lastAccessToken) {
          throw new Error(
            "ChatGPT sign-in refresh returned an unchanged access token. Sign in again with ChatGPT in CoCalc.",
          );
        }
        const previousAccountId =
          typeof request.params?.previousAccountId === "string"
            ? request.params.previousAccountId.trim()
            : "";
        if (
          previousAccountId &&
          refreshed.chatgptAccountId !== previousAccountId
        ) {
          logger.warn(
            "codex project runtime: refreshed chatgpt account mismatch",
            {
              projectId,
              accountId,
              previousAccountId,
              refreshedAccountId: refreshed.chatgptAccountId,
            },
          );
        }
        lastAccessToken = refreshed.accessToken;
        return {
          accessToken: refreshed.accessToken,
          chatgptAccountId: refreshed.chatgptAccountId,
          chatgptPlanType: refreshed.chatgptPlanType ?? null,
        };
      }
      default:
        throw new Error(`unsupported app-server request: ${request.method}`);
    }
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function podman(
  args: string[],
  {
    timeoutMs = PODMAN_TIMEOUT_MS,
    label,
    launcher,
    env,
    policy,
  }: {
    timeoutMs?: number;
    label?: string;
    launcher?: ReturnType<typeof projectPoolPodmanLauncher>;
    env?: NodeJS.ProcessEnv;
    policy?: PodmanLaunchPolicy;
  } = {},
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFilePodman(
      args,
      {
        launcher,
        policy,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const detail = truncateForLog(stderr || stdout);
        const timedOut =
          (err as any)?.killed === true ||
          `${(err as any)?.code ?? ""}` === "ETIMEDOUT";
        const context = label ? ` (${label})` : "";
        reject(
          new Error(
            timedOut
              ? `podman${context} timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`
              : `podman${context} failed${detail ? `: ${detail}` : ""}`,
          ),
        );
      },
    );
  });
}

async function podmanOutput(
  args: string[],
  {
    timeoutMs = PODMAN_TIMEOUT_MS,
    label,
  }: { timeoutMs?: number; label?: string } = {},
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    execFilePodman(
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout ?? "");
          return;
        }
        const detail = truncateForLog(stderr || stdout);
        const timedOut =
          (err as any)?.killed === true ||
          `${(err as any)?.code ?? ""}` === "ETIMEDOUT";
        const context = label ? ` (${label})` : "";
        reject(
          new Error(
            timedOut
              ? `podman${context} timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`
              : `podman${context} failed${detail ? `: ${detail}` : ""}`,
          ),
        );
      },
    );
  });
}

async function containerExists(name: string): Promise<boolean> {
  try {
    await podman(["container", "exists", name], {
      label: "container exists",
    });
    return true;
  } catch {
    return false;
  }
}

function isPodmanContainerMissingError(err: unknown): boolean {
  const message = `${err}`.toLowerCase();
  return (
    message.includes("no such container") ||
    message.includes("no such object") ||
    message.includes("does not exist") ||
    message.includes("unable to find")
  );
}

async function containerListedAsRunning(name: string): Promise<boolean> {
  const output = await podmanOutput(
    ["ps", "--filter", `name=^${name}$`, "--format", "{{.Names}}"],
    {
      label: "container ps running",
    },
  );
  return output
    .split("\n")
    .map((line) => line.trim())
    .includes(name);
}

async function containerIsRunning(name: string): Promise<boolean> {
  try {
    const output = await podmanOutput(
      ["inspect", "-f", "{{.State.Running}}", name],
      {
        label: "container inspect running",
      },
    );
    return output.trim() === "true";
  } catch (inspectErr) {
    if (isPodmanContainerMissingError(inspectErr)) {
      return false;
    }
    try {
      if (await containerListedAsRunning(name)) {
        logger.warn(
          "codex project runtime: podman inspect failed but podman ps still shows the container running",
          {
            name,
            err: `${inspectErr}`,
          },
        );
        return true;
      }
      logger.warn(
        "codex project runtime: podman inspect failed and podman ps did not show the container running",
        {
          name,
          err: `${inspectErr}`,
        },
      );
      return false;
    } catch (psErr) {
      logger.warn("codex project runtime: podman running-state probes failed", {
        name,
        inspectErr: `${inspectErr}`,
        psErr: `${psErr}`,
      });
      return false;
    }
  }
}

export async function ensureProjectContainerRunning({
  accountId,
  projectId,
  timeout = PROJECT_START_TIMEOUT_MS,
}: {
  accountId?: string;
  projectId: string;
  timeout?: number;
}): Promise<void> {
  const deadline = Date.now() + timeout;
  const name = projectContainerName(projectId);
  if (await containerIsRunning(name)) return;
  if (Date.now() >= deadline)
    throw new Error("project startup deadline expired before start request");

  const row = getProject(projectId);
  if (!row) {
    throw new Error(`project ${projectId} is not hosted on this project-host`);
  }

  const state = `${row.state ?? ""}`.trim().toLowerCase();
  if (state === "starting" || state === "running") {
    logger.warn(
      "codex project runtime: cached project state is stale; container missing, forcing start",
      {
        projectId,
        state,
      },
    );
  } else {
    logger.info("codex project runtime: starting project container", {
      projectId,
      state,
    });
  }
  await startProjectWithAdmission({
    account_id: accountId,
    project_id: projectId,
    autostart: true,
    timeout: Math.max(1, deadline - Date.now()),
  });

  while (Date.now() < deadline) {
    if (await containerIsRunning(name)) return;
    await delay(PROJECT_START_POLL_MS);
  }
  throw new Error(
    `project container ${name} did not start within ${timeout}ms`,
  );
}

export async function resolveCodexBinary(): Promise<{
  hostPath: string;
  containerPath: string;
  mount: string;
}> {
  const configuredBinPath = process.env.COCALC_BIN_PATH;
  if (configuredBinPath) {
    const candidate = join(configuredBinPath, "codex");
    try {
      await fs.stat(candidate);
      const hostDir = dirname(candidate);
      const mount = "/opt/codex/bin";
      const containerPath = join(mount, basename(candidate));
      return { hostPath: candidate, containerPath, mount: hostDir };
    } catch {
      // Ignore missing codex in COCALC_BIN_PATH and fall back to normal resolution.
    }
  }

  const requested = process.env.COCALC_CODEX_BIN ?? "codex";
  let hostPath = requested;
  if (!isAbsolute(hostPath)) {
    const resolved = await which(requested);
    if (!resolved) {
      throw new Error(
        `COCALC_CODEX_BIN must be absolute or in PATH (got ${requested})`,
      );
    }
    hostPath = resolved;
  }
  const hostDir = dirname(hostPath);
  const mount = "/opt/codex/bin";
  const containerPath = join(mount, basename(hostPath));
  return { hostPath, containerPath, mount: hostDir };
}

const containerLeases = new RefcountLeaseManager<string>({
  delayMs: CONTAINER_TTL_MS,
  disposer: async (key: string) => {
    const { projectId, contextId } = parseLeaseKey(key);
    const name = codexContainerName(projectId, contextId);
    try {
      await podman(["rm", "-f", "-t", "0", name], {
        label: "container rm",
      });
    } catch (err) {
      logger.debug("codex container rm failed", {
        projectId,
        contextId,
        err: `${err}`,
      });
    }
    await unmount(projectId);
  },
});

async function ensureContainer({
  projectId,
  accountId,
  authRuntime,
  extraEnv,
}: {
  projectId: string;
  accountId?: string;
  authRuntime: CodexAuthRuntime;
  extraEnv?: NodeJS.ProcessEnv;
}): Promise<ContainerInfo> {
  const { home, scratch } = await localPath({ project_id: projectId });
  const image = (await fs.readFile(getImageNamePath(home), "utf8")).trim();
  const rootfs = await mountRootFs({
    project_id: projectId,
    home,
    config: { image },
  });
  // The launch gate: refused on a separate host (no podman call at all).
  const launchPolicy = sideLaunchPolicy("codex", "run");
  const name = codexContainerName(projectId, authRuntime.contextId);
  const { containerPath, mount } = await resolveCodexBinary();
  const codexHome =
    authRuntime.codexHome ??
    (authRuntime.source === "shared-home"
      ? resolveSharedCodexHome()
      : undefined);
  const projectRow = getProject(projectId);
  const hasGpu =
    projectRow?.run_quota?.gpu === true ||
    (projectRow?.run_quota?.gpu_count ?? 0) > 0;

  if (await containerExists(name)) {
    if (!(await containerIsRunning(name))) {
      logger.warn(
        "codex project container exists but is not running; recreating",
        {
          projectId,
          name,
          auth: redactCodexAuthRuntime(authRuntime),
        },
      );
      try {
        await podman(["rm", "-f", "-t", "0", name], {
          label: "container rm stale",
        });
      } catch (err) {
        logger.warn("failed removing stale codex project container", {
          projectId,
          name,
          err: `${err}`,
        });
      }
    } else {
      try {
        await verifyProjectContainerInPool({ project_id: projectId, name });
        return {
          name,
          rootfs,
          codexPath: containerPath,
          home,
          scratch,
        };
      } catch (err) {
        logger.warn("running codex container is outside project pool", {
          projectId,
          name,
          err: `${err}`,
        });
        await podman(["rm", "-f", "-t", "0", name], {
          label: "container rm uncontained",
        });
      }
    }
  }

  const args: string[] = [];
  args.push(
    "run",
    ...(await podmanRuntimeArgs()),
    "--cgroups=disabled",
    "--detach",
    "--rm",
  );
  // Codex should see the same sudo-capable project environment as terminals.
  args.push(...launchPolicy.usernsArgs);
  const selectedNetwork = networkArgument();
  args.push(selectedNetwork);
  const hostAliasAddress =
    await resolveHostContainersInternalAddress(selectedNetwork);
  if (hostAliasAddress) {
    // Network-disabled projects still reach the authenticated, host-local
    // Codex proxy. Their blocked DNS cannot resolve this Podman alias itself.
    args.push("--add-host", `host.containers.internal:${hostAliasAddress}`);
  }
  if (hasGpu) {
    args.push("--device", "nvidia.com/gpu=all");
    args.push("--security-opt", "label=disable");
  }
  args.push("--name", name, "--hostname", name);
  args.push("--workdir", PROJECT_RUNTIME_HOME);

  const env = await getEnvironment({
    project_id: projectId,
    HOME: PROJECT_RUNTIME_HOME,
    image,
  });
  if (!env.OPENAI_API_KEY?.trim()) {
    // Avoid passing an empty OPENAI_API_KEY, which can force unauthenticated
    // API mode and shadow valid file-based auth.
    delete env.OPENAI_API_KEY;
  }
  const optionalCerts = await getOptionalCertMounts();
  for (const key in optionalCerts.env) {
    if (!env[key]) {
      env[key] = optionalCerts.env[key];
    }
  }
  for (const key in authRuntime.env) {
    env[key] = authRuntime.env[key];
  }
  const cliBearer = await resolveProjectCliBearer({
    projectId,
    accountId,
    currentEnv: { ...env, ...authRuntime.env, ...extraEnv },
  });
  if (cliBearer) {
    env.COCALC_BEARER_TOKEN = cliBearer;
    env.COCALC_AGENT_TOKEN = cliBearer;
  }
  applyProjectRuntimeCliEnv(env, accountId);
  if (extraEnv) {
    for (const key in extraEnv) {
      if (typeof extraEnv[key] === "string") {
        const value = `${extraEnv[key]}`;
        if (key === "OPENAI_API_KEY" && !value.trim()) {
          // Do not let an empty per-turn env override a resolved auth key.
          continue;
        }
        if (shouldProtectResolvedRuntimeEnv({ key, value, env })) {
          continue;
        }
        env[key] = value;
      }
    }
  }
  env.COCALC_API_URL = resolveProjectRuntimeApiUrl(env.COCALC_API_URL);
  applyProjectRuntimeCliEnv(env, accountId);
  const spawnEnv = pushPodmanEnv(args, env);

  args.push(mountArg({ source: home, target: PROJECT_RUNTIME_HOME }));
  // Best effort: the project home mount may already provide this path.
  await ensureDirectoryBeneath(home, [".codex"]);
  if (scratch) {
    args.push(mountArg({ source: scratch, target: "/tmp" }));
  }
  const sharedScratchMount = await resolveSharedScratchMount();
  if (sharedScratchMount) {
    args.push(
      mountArg({
        source: sharedScratchMount.source,
        target: sharedScratchMount.target,
      }),
    );
  }
  const mounts = getCoCalcMounts();
  for (const src in mounts) {
    try {
      await fs.stat(src);
      args.push(mountArg({ source: src, target: mounts[src], readOnly: true }));
    } catch {
      logger.debug("codex project: skipping missing optional mount", {
        projectId,
        source: src,
        target: mounts[src],
      });
    }
  }
  args.push(
    mountArg({ source: mount, target: "/opt/codex/bin", readOnly: true }),
  );
  if (codexHome && authRuntime.source === "shared-home") {
    try {
      const stat = await fs.stat(codexHome);
      if (stat.isDirectory()) {
        args.push(
          mountArg({ source: codexHome, target: PROJECT_RUNTIME_CODEX_HOME }),
        );
      }
    } catch {
      // ignore if codex home missing
    }
  }
  if (codexHome && authRuntime.source === "subscription") {
    // Device login uses this non-overlapping mount as CODEX_HOME. Do not put
    // it below /home/user: the project-home bind mount can shadow nested file
    // mounts, causing Codex to write account credentials into project storage.
    args.push(
      mountArg({
        source: codexHome,
        target: PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME,
      }),
    );
    // Subscription auth should not live in project storage. Mount only the auth
    // files from secrets, while keeping project-local sessions in the runtime home.
    const authPath = join(codexHome, "auth.json");
    const configPath = join(codexHome, "config.toml");
    try {
      const stat = await fs.stat(authPath);
      if (stat.isFile()) {
        args.push(
          mountArg({
            source: authPath,
            target: join(PROJECT_RUNTIME_CODEX_HOME, "auth.json"),
          }),
        );
      }
    } catch {
      // missing auth file -- runtime may fail auth, but do not fall back to
      // workspace auth.json in launchpad mode.
    }
    try {
      const stat = await fs.stat(configPath);
      if (stat.isFile()) {
        args.push(
          mountArg({
            source: configPath,
            target: join(PROJECT_RUNTIME_CODEX_HOME, "config.toml"),
          }),
        );
      }
    } catch {
      // optional
    }
  }
  if (authRuntime.source !== "shared-home") {
    const builtinSkillMounts = await getBuiltinLaunchpadSkillMounts(home);
    for (const mount of builtinSkillMounts) {
      args.push(
        mountArg({
          source: mount.source,
          target: mount.target,
          readOnly: mount.readOnly,
        }),
      );
    }
  }
  for (const mount of optionalCerts.mounts) {
    args.push(
      mountArg({
        source: mount.source,
        target: mount.target,
        readOnly: mount.readOnly,
      }),
    );
  }

  args.push("--rootfs", rootfs);
  // Infrastructure startup must not source project-controlled shell profiles.
  args.push("/bin/sh", "-c", "PATH=/usr/bin:/bin exec sleep infinity");

  logger.debug("codex project container: podman", {
    projectId,
    name,
    auth: redactCodexAuthRuntime(authRuntime),
    cmd: redactPodmanArgs(args),
  });
  await podman(args, {
    label: "container run",
    launcher: projectPoolPodmanLauncher(projectId),
    env: spawnEnv,
    policy: launchPolicy,
  });
  try {
    await verifyProjectContainerInPool({ project_id: projectId, name });
  } catch (err) {
    await podman(["rm", "-f", "-t", "0", name], {
      label: "container rm uncontained",
    }).catch(() => {});
    throw err;
  }

  return {
    name,
    rootfs,
    codexPath: containerPath,
    home,
    scratch,
  };
}

function toStringEnv(env?: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const key in env) {
    if (typeof env[key] === "string") {
      out[key] = `${env[key]}`;
    }
  }
  return out;
}

export type SpawnCodexInProjectContainerOptions = {
  projectId: string;
  accountId?: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  execOnlyEnv?: NodeJS.ProcessEnv;
  authRuntime?: CodexAuthRuntime;
  touchReason?: string | false;
  forceRefreshSiteKey?: boolean;
  paymentSource?: import("@cocalc/util/ai/codex").CodexPaymentSourcePreference;
  credentialId?: string;
  syncSubscriptionAuthOnExit?: boolean;
};

export type SpawnCodexInProjectContainerResult = {
  proc: ChildProcessWithoutNullStreams;
  cmd: string;
  args: string[];
  cwd?: string;
  authRuntime: CodexAuthRuntime;
  containerName: string;
  home: string;
  scratch?: string;
};

export async function spawnCodexInProjectContainer({
  projectId,
  accountId,
  args,
  cwd,
  env: extraEnv,
  execOnlyEnv,
  authRuntime: explicitAuthRuntime,
  touchReason = "codex",
  forceRefreshSiteKey = false,
  paymentSource = "auto",
  credentialId,
  syncSubscriptionAuthOnExit = true,
}: SpawnCodexInProjectContainerOptions): Promise<SpawnCodexInProjectContainerResult> {
  // The launch gate, before anything else: this path runs Codex in a side
  // container, which a separate host refuses (no podman call at all).
  sideLaunchPolicy("codex", "run");
  const authRuntime =
    explicitAuthRuntime ??
    (await resolveCodexAuthRuntime({
      projectId,
      accountId,
      forceRefreshSiteKey,
      preference: paymentSource,
      credentialId,
    }));
  if (authRuntime.source === "site-api-key") {
    // The site's OpenAI key reaches Codex only through the funded proxy
    // (spawnCodexAppServerInProjectRuntime); never put it in a project
    // container's environment.
    throw new Error("site-funded Codex is not available through this path");
  }
  let codexArgs = ["--config", SHELL_ENVIRONMENT_EXCLUDE_CONFIG, ...args];
  const providerArgs = getManagedOpenAiProviderArgs(authRuntime);
  if (providerArgs) {
    codexArgs = [...codexArgs, ...providerArgs];
    logger.debug("codex project: forcing managed OpenAI provider config", {
      projectId,
      accountId,
      source: authRuntime.source,
      streamIdleTimeoutMs: getCodexProviderStreamIdleTimeoutMs(),
      websocketConnectTimeoutMs: getCodexProviderWebsocketConnectTimeoutMs(),
      provider: API_KEY_PROVIDER_ID,
    });
  }
  if (explicitAuthRuntime) {
    logger.debug("using explicit codex auth runtime", {
      projectId,
      accountId,
      ...redactCodexAuthRuntime(authRuntime),
    });
  } else {
    logResolvedCodexAuthRuntime(projectId, accountId, authRuntime);
  }
  const key = leaseKey(projectId, authRuntime.contextId);
  const release = await containerLeases.acquire(key);
  let info: ContainerInfo | undefined;
  try {
    info = await withTimeout(
      ensureContainer({ projectId, accountId, authRuntime, extraEnv }),
      CONTAINER_SETUP_TIMEOUT_MS,
      `codex container setup (project=${projectId})`,
    );
  } catch (err) {
    await release();
    throw err;
  }

  const execArgs: string[] = [
    "exec",
    "-i",
    "-u",
    CODEX_EXEC_USER,
    "--workdir",
    normalizeProjectRuntimeCwd(cwd),
    "-e",
    `HOME=${PROJECT_RUNTIME_HOME}`,
    "-e",
    `USER=${DEFAULT_PROJECT_RUNTIME_USER}`,
    "-e",
    `LOGNAME=${DEFAULT_PROJECT_RUNTIME_USER}`,
  ];
  const execEnv = {
    ...authRuntime.env,
    ...toStringEnv(extraEnv),
    ...toStringEnv(execOnlyEnv),
  };
  let restrictedEgress: RestrictedCodexEgressProxySession | undefined;
  const cliBearer = await resolveProjectCliBearer({
    projectId,
    accountId,
    currentEnv: execEnv,
  });
  if (cliBearer) {
    execEnv.COCALC_BEARER_TOKEN = cliBearer;
    execEnv.COCALC_AGENT_TOKEN = cliBearer;
  }
  applyProjectRuntimeCliEnv(execEnv, accountId);
  execEnv.COCALC_API_URL = resolveProjectRuntimeApiUrl(execEnv.COCALC_API_URL);
  if (!execEnv.OPENAI_API_KEY?.trim()) {
    // Avoid overriding runtime key selection with an empty per-turn value.
    delete execEnv.OPENAI_API_KEY;
  }
  try {
    restrictedEgress = await addRestrictedCodexEgress({
      projectId,
      execEnv,
    });
  } catch (err) {
    await release();
    throw err;
  }
  if (restrictedEgress) {
    // Codex intentionally ignores ambient proxy variables unless this feature
    // is enabled. The proxy itself only permits authenticated OpenAI tunnels.
    codexArgs = ["--config", RESPECT_SYSTEM_PROXY_CONFIG, ...codexArgs];
  }
  const spawnEnv = pushPodmanEnv(execArgs, execEnv);
  execArgs.push(info.name, info.codexPath, ...codexArgs);
  logger.debug("codex project: podman exec", redactPodmanArgs(execArgs));
  const launcher = projectPoolPodmanLauncher(projectId);
  let proc: ChildProcessWithoutNullStreams;
  try {
    proc = spawnPodmanPiped(execArgs, {
      launcher,
      env: spawnEnv,
      policy: execLaunchPolicy(info.name, {
        userArgs: ["-u", CODEX_EXEC_USER],
        feature: "codex",
      }),
    });
  } catch (err) {
    restrictedEgress?.close();
    await release();
    throw err;
  }
  proc.once("close", () => restrictedEgress?.close());
  proc.on("exit", async () => {
    try {
      if (
        syncSubscriptionAuthOnExit &&
        authRuntime.source === "subscription" &&
        accountId &&
        authRuntime.codexHome
      ) {
        try {
          await syncSubscriptionAuthToRegistryIfChanged({
            projectId,
            accountId,
            credentialId: authRuntime.credentialId,
            codexHome: authRuntime.codexHome,
          });
        } catch (err) {
          logger.debug("codex project: failed syncing subscription auth", {
            projectId,
            accountId,
            credentialId: authRuntime.credentialId,
            codexHome: authRuntime.codexHome,
            err: `${err}`,
          });
        }
      }
      await release();
    } finally {
      if (touchReason) {
        void touchProjectLastEdited(projectId, touchReason);
      }
    }
  });
  return {
    proc,
    cmd: "podman",
    args: execArgs,
    cwd,
    authRuntime,
    containerName: info.name,
    home: info.home,
    scratch: info.scratch,
  };
}

type SpawnCodexAppServerInProjectRuntimeOptions = {
  projectId: string;
  accountId?: string;
  agentSessionKey?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isolatedCodexHome?: boolean;
  forceRefreshSiteKey?: boolean;
  touchReason?: string | false;
  siteFundedTurn?: CodexSiteFundedTurnRequest;
  paymentSource?: import("@cocalc/util/ai/codex").CodexPaymentSourcePreference;
  credentialId?: string;
  codexHome?: string;
};

type SpawnCodexAppServerInProjectRuntimeResult = {
  proc: ChildProcessWithoutNullStreams;
  cmd: string;
  args: string[];
  logArgs: string;
  cwd?: string;
  authRuntime: CodexAuthRuntime;
  home: string;
  scratch?: string;
  appServerLogin?: CodexAppServerLoginHint;
  handleAppServerRequest?: CodexAppServerRequestHandler;
  runtimeEnv?: Record<string, string>;
  setAgentSessionKey?: (agentSessionKey: string) => Promise<void>;
  beginConnectorTurn?: (chat: AcpChatContext) => Promise<string | undefined>;
  endConnectorTurn?: () => Promise<void>;
  siteFundedTurn?: CodexSiteFundedTurnRuntime;
};

async function closeSiteFundedTurnAfterRuntimeFailure({
  siteFundedTurn,
  projectId,
  stage,
}: {
  siteFundedTurn: CodexSiteFundedTurnRuntime | undefined;
  projectId: string;
  stage: string;
}): Promise<void> {
  if (!siteFundedTurn) return;
  try {
    await siteFundedTurn.close();
  } catch (err) {
    logger.error("failed to close site-funded Codex runtime", {
      projectId,
      stage,
      err: `${err}`,
    });
  }
}

async function spawnCodexAppServerInProjectRuntime({
  projectId,
  accountId,
  agentSessionKey,
  cwd,
  env: extraEnv,
  isolatedCodexHome = false,
  forceRefreshSiteKey = false,
  touchReason = "codex",
  siteFundedTurn: siteFundedTurnRequest,
  paymentSource = "auto",
  credentialId,
  codexHome,
}: SpawnCodexAppServerInProjectRuntimeOptions): Promise<SpawnCodexAppServerInProjectRuntimeResult> {
  refuseCodexOffKeepId(projectId);
  const authRuntime =
    codexHome && accountId
      ? subscriptionRuntime({
          projectId,
          accountId,
          codexHome,
          credentialId,
        })
      : await resolveCodexAuthRuntime({
          projectId,
          accountId,
          forceRefreshSiteKey,
          preference: paymentSource,
          credentialId,
        });
  logResolvedCodexAuthRuntime(projectId, accountId, authRuntime);
  await ensureProjectContainerRunning({ projectId, accountId });
  const { home, scratch } = await localPath({ project_id: projectId });
  await scrubBrokenProjectCodexAuthArtifacts(home, authRuntime);
  await purgeCredentialShellSnapshots(home);
  const initialExecEnv = toStringEnv(extraEnv);
  if (
    isolatedCodexHome &&
    !shouldForceEphemeralAppServerAuthStorage(authRuntime)
  ) {
    throw new Error(
      "isolated Codex home requires host-managed app-server authentication",
    );
  }
  let siteFundedTurn: CodexSiteFundedTurnRuntime | undefined;
  if (authRuntime.source === "site-api-key" && siteFundedTurnRequest) {
    if (!accountId)
      throw new Error("accountId is required for site-funded Codex");
    const apiKey = authRuntime.env.OPENAI_API_KEY?.trim();
    if (!apiKey) throw new Error("site OpenAI API key is unavailable");
    siteFundedTurn = await beginSiteFundedCodexTurn({
      accountId,
      projectId,
      fundedTurnId: siteFundedTurnRequest.fundedTurnId,
      idempotencyKey: siteFundedTurnRequest.idempotencyKey,
      path: siteFundedTurnRequest.path,
      apiKey,
    });
  }
  const appServerLogin = siteFundedTurn
    ? undefined
    : await resolveAppServerLoginHint(authRuntime);
  // Staged credentials are verification-only. In particular, do not let a
  // refresh request pull an older authoritative credential into staging.
  const handleAppServerRequest = codexHome
    ? undefined
    : createAppServerRequestHandler({
        projectId,
        accountId,
        authRuntime,
        appServerLogin,
      });
  const name = projectContainerName(projectId);
  let cliTokenLease: Awaited<ReturnType<typeof createProjectCliTokenLease>>;
  try {
    cliTokenLease = await createProjectCliTokenLease({
      projectId,
      accountId,
      agentSessionKey,
      currentEnv: initialExecEnv,
      home,
      scratch,
    });
  } catch (err) {
    await closeSiteFundedTurnAfterRuntimeFailure({
      siteFundedTurn,
      projectId,
      stage: "project CLI identity setup",
    });
    throw err;
  }

  const execArgs: string[] = [
    "exec",
    "-i",
    "-u",
    CODEX_EXEC_USER,
    "--workdir",
    normalizeProjectRuntimeCwd(cwd),
    "-e",
    `HOME=${PROJECT_RUNTIME_HOME}`,
    "-e",
    `USER=${DEFAULT_PROJECT_RUNTIME_USER}`,
    "-e",
    `LOGNAME=${DEFAULT_PROJECT_RUNTIME_USER}`,
  ];
  const execEnv = initialExecEnv;
  let restrictedEgress: RestrictedCodexEgressProxySession | undefined;
  let isolatedCodexHomeHostPath: string | undefined;
  if (siteFundedTurn) {
    execEnv.OPENAI_API_KEY = siteFundedTurn.providerToken;
  }
  delete execEnv.COCALC_BEARER_TOKEN;
  delete execEnv.COCALC_AGENT_TOKEN;
  delete execEnv.COCALC_BEARER_TOKEN_FILE;
  delete execEnv.COCALC_AGENT_TOKEN_FILE;
  delete execEnv.COCALC_AGENT_IDENTITY_FILE;
  delete execEnv.COCALC_CONNECTOR_API_KEY_FILE;
  // Never inherit another turn's reference path. Codex shell commands inherit
  // the process environment, not the unsupported turn/start.env field.
  execEnv[TURN_MENTION_FILE_ENV] = "";
  if (cliTokenLease) {
    if (cliTokenLease.identityContainerPath) {
      execEnv.COCALC_AGENT_IDENTITY_FILE = cliTokenLease.identityContainerPath;
      execEnv[TURN_MENTION_FILE_ENV] = turnMentionFilePath(
        cliTokenLease.identityContainerPath,
      );
    }
    if (cliTokenLease.connectorContainerPath) {
      execEnv.COCALC_CONNECTOR_API_KEY_FILE =
        cliTokenLease.connectorContainerPath;
    }
    execEnv.COCALC_BEARER_TOKEN_FILE = cliTokenLease.containerPath;
    execEnv.COCALC_AGENT_TOKEN_FILE = cliTokenLease.containerPath;
  }
  if (
    appServerLogin?.type === "apiKey" &&
    execEnv.OPENAI_API_KEY &&
    execEnv.OPENAI_API_KEY === authRuntime.env.OPENAI_API_KEY
  ) {
    delete execEnv.OPENAI_API_KEY;
  }
  if (!execEnv.OPENAI_API_KEY?.trim()) {
    delete execEnv.OPENAI_API_KEY;
  }
  const runtimeEnv = {
    ...(appServerLogin?.type === "apiKey" ? {} : authRuntime.env),
    ...execEnv,
  };
  delete runtimeEnv.COCALC_BEARER_TOKEN;
  delete runtimeEnv.COCALC_AGENT_TOKEN;
  delete runtimeEnv.COCALC_CONNECTOR_API_KEY_FILE;
  if (cliTokenLease) {
    runtimeEnv.COCALC_BEARER_TOKEN_FILE = cliTokenLease.containerPath;
    runtimeEnv.COCALC_AGENT_TOKEN_FILE = cliTokenLease.containerPath;
    if (cliTokenLease.connectorContainerPath) {
      runtimeEnv.COCALC_CONNECTOR_API_KEY_FILE =
        cliTokenLease.connectorContainerPath;
    }
  }
  if (siteFundedTurn) {
    // The proxy credential is only needed by the Codex process itself. Do not
    // also expose it to commands that Codex starts inside the turn.
    delete runtimeEnv.OPENAI_API_KEY;
  }
  applyProjectRuntimeCliEnv(execEnv, accountId);
  execEnv.COCALC_API_URL = resolveProjectRuntimeApiUrl(execEnv.COCALC_API_URL);
  applyProjectRuntimeCliEnv(execEnv, accountId);
  applyProjectRuntimeCliEnv(runtimeEnv, accountId);
  runtimeEnv.COCALC_API_URL = resolveProjectRuntimeApiUrl(
    runtimeEnv.COCALC_API_URL,
  );
  applyProjectRuntimeCliEnv(runtimeEnv, accountId);
  if (cliTokenLease?.connectorContainerPath) {
    cliTokenLease.applyCliConnectorEnv(execEnv);
    cliTokenLease.applyCliConnectorEnv(runtimeEnv);
  }
  try {
    restrictedEgress = await addRestrictedCodexEgress({
      projectId,
      execEnv,
    });
    if (isolatedCodexHome) {
      // Upstream's file model cache is not account-scoped. Status probes use a
      // fresh home so one project collaborator cannot seed another's catalog.
      const relativeParts = [".cocalc", "codex-account-status", randomUUID()];
      const relativePath = join(...relativeParts);
      assertHostWritableRuntimeRoot(scratch, "isolated Codex home");
      const hostRoot = scratch ?? home;
      isolatedCodexHomeHostPath = join(hostRoot, relativePath);
      await makeDirectoryBeneath(hostRoot, relativeParts);
      const containerPath = join(
        scratch ? "/tmp" : PROJECT_RUNTIME_HOME,
        relativePath,
      );
      execEnv.CODEX_HOME = containerPath;
      runtimeEnv.CODEX_HOME = containerPath;
    }
  } catch (err) {
    restrictedEgress?.close();
    await cliTokenLease?.close();
    await closeSiteFundedTurnAfterRuntimeFailure({
      siteFundedTurn,
      projectId,
      stage: "restricted egress setup",
    });
    await removeIsolatedCodexHome(isolatedCodexHomeHostPath);
    throw err;
  }
  const spawnEnv = pushPodmanEnv(execArgs, execEnv);
  const codexArgs: string[] = [];
  const providerArgs = siteFundedTurn
    ? getManagedOpenAiProviderArgs(authRuntime, {
        baseUrl: siteFundedTurn.providerBaseUrl,
        contextWindowTokens: siteFundedTurn.policy.contextWindowTokens,
        autoCompactTokenLimit: siteFundedTurn.policy.autoCompactTokenLimit,
      })
    : appServerLogin?.type === "apiKey"
      ? undefined
      : getManagedOpenAiProviderArgs(authRuntime);
  if (providerArgs) {
    codexArgs.push(...providerArgs);
    logger.debug(
      "codex project runtime: forcing managed OpenAI provider config",
      {
        projectId,
        accountId,
        source: authRuntime.source,
        streamIdleTimeoutMs: getCodexProviderStreamIdleTimeoutMs(),
        websocketConnectTimeoutMs: getCodexProviderWebsocketConnectTimeoutMs(),
        provider: API_KEY_PROVIDER_ID,
      },
    );
  }
  if (restrictedEgress) {
    codexArgs.push("--config", RESPECT_SYSTEM_PROXY_CONFIG);
  }
  // Every mode: Codex's shell must never see a credential in its env.
  codexArgs.push("--config", SHELL_ENVIRONMENT_EXCLUDE_CONFIG);
  if (shouldForceEphemeralAppServerAuthStorage(authRuntime)) {
    // Host-managed auth must stay in-process only. Otherwise app-server's
    // apiKey login path can write credentials into the collaborative
    // project-local CODEX_HOME. ChatGPT tokens are installed as external
    // in-memory auth; refreshes are delegated to the host request handler,
    // which updates the registry-backed subscription home directly.
    codexArgs.push("--config", EPHEMERAL_AUTH_STORE_CONFIG);
  }
  execArgs.push(
    name,
    getProjectRuntimeCodexPath(),
    ...codexArgs,
    ...CODEX_APP_SERVER_FEATURE_ARGS,
    "app-server",
    "--listen",
    "stdio://",
  );
  logger.debug("codex project runtime: podman exec", {
    projectId,
    auth: redactCodexAuthRuntime(authRuntime),
    loginType: appServerLogin?.type,
    cmd: redactPodmanArgs(execArgs),
  });
  const launcher = projectPoolPodmanLauncher(projectId);
  let proc: ChildProcessWithoutNullStreams;
  try {
    proc = spawnPodmanPiped(execArgs, {
      launcher,
      env: spawnEnv,
      policy: execLaunchPolicy(name, {
        userArgs: ["-u", CODEX_EXEC_USER],
        feature: "codex",
      }),
    });
  } catch (err) {
    restrictedEgress?.close();
    await cliTokenLease?.close();
    await closeSiteFundedTurnAfterRuntimeFailure({
      siteFundedTurn,
      projectId,
      stage: "app-server process spawn",
    });
    await removeIsolatedCodexHome(isolatedCodexHomeHostPath);
    throw err;
  }
  proc.once("close", () => {
    restrictedEgress?.close();
    void cliTokenLease?.close();
    void removeIsolatedCodexHome(isolatedCodexHomeHostPath);
  });
  proc.on("exit", async () => {
    try {
      if (
        authRuntime.source === "subscription" &&
        accountId &&
        authRuntime.codexHome &&
        !codexHome
      ) {
        try {
          await syncSubscriptionAuthToRegistryIfChanged({
            projectId,
            accountId,
            credentialId: authRuntime.credentialId,
            codexHome: authRuntime.codexHome,
          });
        } catch (err) {
          logger.debug(
            "codex project runtime: failed syncing subscription auth",
            {
              projectId,
              accountId,
              codexHome: authRuntime.codexHome,
              err: `${err}`,
            },
          );
        }
      }
    } finally {
      await cliTokenLease?.endConnectorTurn().catch((err) => {
        logger.warn("managed CoCalc connector revocation unconfirmed", {
          projectId,
          err: `${err}`,
        });
      });
      await cliTokenLease?.close();
      await closeSiteFundedTurnAfterRuntimeFailure({
        siteFundedTurn,
        projectId,
        stage: "app-server process exit",
      });
      if (touchReason) {
        void touchProjectLastEdited(projectId, touchReason);
      }
    }
  });
  return {
    proc,
    cmd: "podman",
    args: execArgs,
    logArgs: redactPodmanArgs(execArgs),
    cwd,
    authRuntime,
    home,
    scratch,
    appServerLogin,
    handleAppServerRequest,
    runtimeEnv,
    setAgentSessionKey: cliTokenLease
      ? async (agentSessionKey) => {
          await cliTokenLease.setAgentSessionKey(agentSessionKey);
          // Refresh keeps this run's identity path stable. A newly registered
          // identity needs a fresh process before it can be used by shell tools.
          if (cliTokenLease.identityContainerPath) {
            runtimeEnv.COCALC_AGENT_IDENTITY_FILE =
              cliTokenLease.identityContainerPath;
          }
        }
      : undefined,
    beginConnectorTurn: cliTokenLease
      ? (chat: AcpChatContext) => cliTokenLease.beginConnectorTurn(chat)
      : undefined,
    endConnectorTurn: cliTokenLease
      ? () => cliTokenLease.endConnectorTurn()
      : undefined,
    siteFundedTurn,
  };
}

export function initCodexProjectRunner(): void {
  setCodexProjectSpawner({
    async spawnCodexExec({
      projectId,
      accountId,
      args,
      cwd,
      env: extraEnv,
      forceRefreshSiteKey,
    }) {
      const hasSandboxFlag =
        args.includes("--full-auto") ||
        args.includes("--dangerously-bypass-approvals-and-sandbox") ||
        args.includes("--sandbox");
      if (!hasSandboxFlag) {
        logger.warn(
          "codex project: missing sandbox flag; defaulting to --full-auto",
        );
      }
      const spawned = await spawnCodexInProjectContainer({
        projectId,
        accountId,
        cwd,
        env: extraEnv,
        args: hasSandboxFlag ? args : ["--full-auto", ...args],
        touchReason: "codex",
        forceRefreshSiteKey,
      });
      return {
        proc: spawned.proc,
        cmd: spawned.cmd,
        args: spawned.args,
        cwd: spawned.cwd,
        authSource: spawned.authRuntime.source,
        containerPathMap: {
          rootHostPath: spawned.home,
          scratchHostPath: spawned.scratch,
        },
      };
    },
    async spawnCodexAppServer({
      projectId,
      accountId,
      agentSessionKey,
      cwd,
      env: extraEnv,
      isolatedCodexHome,
      touchReason,
      siteFundedTurn,
      paymentSource,
      credentialId,
      codexHome,
    }) {
      const spawned = await spawnCodexAppServerInProjectRuntime({
        projectId,
        accountId,
        agentSessionKey,
        cwd,
        env: extraEnv,
        isolatedCodexHome,
        touchReason: touchReason ?? "codex",
        siteFundedTurn,
        paymentSource,
        credentialId,
        codexHome,
      });
      return {
        proc: spawned.proc,
        cmd: spawned.cmd,
        args: spawned.args,
        logArgs: spawned.logArgs,
        cwd: spawned.cwd,
        authSource: spawned.authRuntime.source,
        containerPathMap: {
          rootHostPath: spawned.home,
          scratchHostPath: spawned.scratch,
        },
        appServerLogin: spawned.appServerLogin,
        handleAppServerRequest: spawned.handleAppServerRequest,
        runtimeEnv: spawned.runtimeEnv,
        setAgentSessionKey: spawned.setAgentSessionKey,
        beginConnectorTurn: spawned.beginConnectorTurn,
        endConnectorTurn: spawned.endConnectorTurn,
        siteFundedTurn: spawned.siteFundedTurn,
        credentialId: spawned.authRuntime.credentialId,
        validateSubscriptionCredential:
          spawned.authRuntime.source === "subscription" &&
          accountId &&
          spawned.authRuntime.codexHome &&
          spawned.authRuntime.credentialId
            ? async () => {
                const result = await pullSubscriptionAuthFromRegistry({
                  projectId,
                  accountId,
                  credentialId: spawned.authRuntime.credentialId,
                  codexHome: spawned.authRuntime.codexHome!,
                  onlyIfNewer: true,
                  requireAuthority: true,
                });
                if (result.missing) {
                  throw new Error(
                    "The selected ChatGPT subscription is no longer available.",
                  );
                }
              }
            : undefined,
      };
    },
  });
}
