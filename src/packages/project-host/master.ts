import getLogger from "@cocalc/backend/logger";
import { executePodman } from "@cocalc/backend/podman";
import { AGENT_RPC_REPORT_VERSION } from "@cocalc/conat/agents/rpc-reports";
import {
  buildHostBaseMetadata,
  buildHostReportMetadata,
} from "./host-report-payload";
import { getProjectContentDomain } from "./content-origin";
import { replyWithin } from "./runtime-lifecycle";
import { randomUUID } from "crypto";
import { readFileSync } from "node:fs";
import { promises as fsPromises } from "node:fs";
import {
  availableParallelism,
  homedir,
  totalmem,
  uptime,
  userInfo,
} from "node:os";
import { dirname, join } from "node:path";
import { getRow, upsertRow } from "@cocalc/lite/hub/sqlite/database";
import {
  createHostRegistryClient,
  createHostControlService,
  type HostControlApi,
  type HostAbuseProcessSnapshotResponse,
  type HostAbuseFilesystemSnapshotResponse,
  type HostDiagnosticCommandOutput,
  type HostFilesystemSnapshotResponse,
  type HostNetworkSnapshotResponse,
  type HostPodmanSnapshotResponse,
  type HostProcessSnapshotResponse,
  type HostProjectStopPolicyRow,
  type HostRuntimeLogSource,
} from "@cocalc/conat/project-host/api";
import { collectAbuseProcessSnapshot } from "./abuse-process-snapshot";
import { collectAbuseFilesystemSnapshot } from "./abuse-filesystem-snapshot";
import { createCachedPodmanSnapshotReader } from "./podman-diagnostics";
import type {
  HostPressureState,
  HostPressureZone,
} from "@cocalc/conat/hub/api/hosts";
import { hubApi } from "@cocalc/lite/hub/api";
import { account_id, data } from "@cocalc/backend/data";
import { resolveProjectHostPreferredMasterConatServer } from "./master-conat-server";
import { setMasterStatusClient } from "./master-status";
import { setSshpiperdPublicKey } from "./ssh/host-keys";
import { ensureSshpiperdKey } from "./ssh/sshpiperd-key";
import { updateAuthorizedKeys, updateProjectUsers } from "./hub/projects";
import { dropComputer } from "./computers";
import {
  deleteVolume,
  getBackupExecutionStatus,
  getFileServerRuntimeStatus,
  invalidateBackupConfig,
  releaseProjectArchiveFreeze,
} from "./file-server";
import { invalidateBackupConfigReply } from "./backup-profile";
import { getHostIntegrity, refreshHostIntegrity } from "./host-integrity";
import { runtimeUidModeHeartbeat } from "@cocalc/project-runner/run/runtime-hardening";
import { ociRuntimeHeartbeat } from "@cocalc/project-runner/run/oci-runtime";
import { getInstalledRuntimeArtifacts, getSoftwareVersions } from "./software";
import { getBootstrapLifecycle } from "./bootstrap-lifecycle";
import { upgradeSoftware } from "./upgrade";
import { executeCode } from "@cocalc/backend/execute-code";
import { podmanEnv } from "@cocalc/backend/podman/env";
import { getConmonContainerProcesses } from "@cocalc/backend/podman/conmon";
import { imageCachePath } from "@cocalc/project-runner/run/rootfs-base";
import {
  getRootfsMountpoint,
  isMounted as isRootfsMounted,
} from "@cocalc/project-runner/run/rootfs";
import {
  deleteProjectLocal,
  getProject,
  upsertProject,
} from "./sqlite/projects";
import {
  getCachedProjectSecretsForRuntime,
  markProjectSecretsCacheMaterialized,
  syncProjectSecretsCache as syncProjectSecretsCacheLocal,
} from "./project-secrets-cache";
import {
  reconcileProjectCgroup,
  refreshProjectSecretsHostPath,
} from "@cocalc/project-runner/run/podman";
import { runnerConfigFromQuota } from "./run-quota";
import {
  projectNetworkPolicyFromRunQuota,
  setProjectNetworkPolicy,
} from "./network-policy";
import { setupProjectSecretSshKey } from "./project-secret-ssh-key";
import { setProjectHostAuthPublicKey } from "./auth-public-key";
import { matchAppRequest } from "./app-request-match";
import {
  deleteRootfsCacheEntry,
  gcDeletedManagedRootfsCacheEntries,
  listRootfsCacheImageNames,
  listRootfsCacheEntries,
  pullRootfsCacheEntry,
} from "./rootfs-cache";
import {
  buildCachedRootfsManifest,
  buildProjectRootfsManifest,
} from "./rootfs-manifest";
import {
  ensureRootfsTrivyScannerPrepared,
  getRootfsTrivyScannerProvisioningStatus,
  startRootfsScannerBackgroundPreparation,
  runRootfsTrivyScan,
} from "./rootfs-scan";
import {
  connect as connectToConat,
  type Client as ConatClient,
} from "@cocalc/conat/core/client";
import { inboxPrefix } from "@cocalc/conat/names";
import {
  fetchMasterConatTokenViaBootstrap,
  getProjectHostBootstrapConatSource,
  getProjectHostMasterConatToken,
  getProjectHostMasterConatTokenPath,
  writeProjectHostMasterConatToken,
} from "./master-conat-token";
import { assertSecureUrlOrLocal } from "@cocalc/backend/network/policy";
import { isValidUUID } from "@cocalc/util/misc";
import { inspectStaticAppRequest } from "./static-apps";
import { startHostMetricsCollector } from "./host-metrics";
import { applyPendingCopies } from "./pending-copies";
import { getManagedComponentStatus } from "./managed-components";
import { getProjectHostAcpWorkerHealth } from "./hub/acp/worker-health";
import { oldestQueuedAcpJobTimestamp } from "@cocalc/lite/hub/sqlite/acp-jobs";
import { rolloutManagedComponents } from "./managed-component-rollout";
import { readHostAgentState } from "./host-agent-state";
import { recordProjectHostRpcTraffic } from "./rpc-traffic-audit";
import {
  applyExamRunLocal,
  closeAndCleanupExamRunLocal,
  getExamRunStatusLocal,
  increaseExamRunCapacityLocal,
  openExamRunLocal,
  rotateExamRunTokenLocal,
  updateExamRunDeadlineLocal,
} from "./exam/controller";
import { upsertProjectStopPolicy } from "./sqlite/stop-policy";
import { querySqlite } from "./sqlite/admin-query";
import { readAgentTurns } from "./agent-turns";
import { startHostPressureController } from "./host-pressure";
import { startPressurePolicyRefresh } from "./pressure-policy";
import { redactRuntimeLogText } from "./runtime-diagnostics-redaction";
import {
  cancelRootfsBuild as cancelRootfsBuildOnHost,
  getRootfsBuildLog as getRootfsBuildLogOnHost,
  getRootfsBuildStatus as getRootfsBuildStatusOnHost,
  startRootfsBuild as startRootfsBuildOnHost,
} from "./rootfs-build-runner";
import { createProjectHostRuntimeHealthMonitor } from "./runtime-health";
import {
  cloudflaredHeartbeatSummary,
  collectCloudflaredDiagnosticSnapshot,
} from "./cloudflared-diagnostics";

const logger = getLogger("project-host:master");

const SUBJECT = "project-hosts";
const MASTER_CONAT_CHECK_MS = Math.max(
  60_000,
  Number(process.env.COCALC_MASTER_CONAT_TOKEN_CHECK_MS ?? 6 * 60 * 60 * 1000),
);
const MASTER_CONAT_ROTATE_WINDOW_MS = Math.max(
  60_000,
  Number(
    process.env.COCALC_MASTER_CONAT_TOKEN_ROTATE_WINDOW_MS ??
      30 * 24 * 60 * 60 * 1000,
  ),
);
const MASTER_CONAT_RETRY_STEPS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
];
const MASTER_CONAT_MISSING_PROBE_MS = Math.max(
  5_000,
  Number(process.env.COCALC_MASTER_CONAT_TOKEN_MISSING_PROBE_MS ?? 30_000),
);
const USER_DELTA_SYNC_MS = Math.max(
  2_000,
  Number(process.env.COCALC_PROJECT_HOST_USER_DELTA_SYNC_MS ?? 10_000),
);
const STOP_POLICY_DELTA_SYNC_MS = Math.max(
  2_000,
  Number(process.env.COCALC_PROJECT_HOST_STOP_POLICY_DELTA_SYNC_MS ?? 10_000),
);
const USER_RECONCILE_MS = Math.max(
  60_000,
  Number(process.env.COCALC_PROJECT_HOST_USER_RECONCILE_MS ?? 5 * 60_000),
);
const STOP_POLICY_RECONCILE_MS = Math.max(
  60_000,
  Number(
    process.env.COCALC_PROJECT_HOST_STOP_POLICY_RECONCILE_MS ?? 5 * 60_000,
  ),
);
const USER_DELTA_BATCH_LIMIT = Math.max(
  50,
  Math.min(
    2_000,
    Number(process.env.COCALC_PROJECT_HOST_USER_DELTA_BATCH_LIMIT ?? 500),
  ),
);
const STOP_POLICY_DELTA_BATCH_LIMIT = Math.max(
  50,
  Math.min(
    2_000,
    Number(
      process.env.COCALC_PROJECT_HOST_STOP_POLICY_DELTA_BATCH_LIMIT ?? 500,
    ),
  ),
);

async function awaitReadyForControl(
  op: string,
  waitUntilReady?: () => Promise<void>,
): Promise<void> {
  if (!waitUntilReady) return;
  const started = Date.now();
  await waitUntilReady();
  const waited_ms = Date.now() - started;
  if (waited_ms >= 1000) {
    logger.info("host control request waited for startup readiness", {
      op,
      waited_ms,
    });
  }
}

function readHostBootId(): string | undefined {
  try {
    const value = readFileSync(
      "/proc/sys/kernel/random/boot_id",
      "utf8",
    ).trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}
const USER_RECONCILE_LIMIT = Math.max(
  100,
  Math.min(
    5_000,
    Number(process.env.COCALC_PROJECT_HOST_USER_RECONCILE_LIMIT ?? 2_000),
  ),
);
const STOP_POLICY_RECONCILE_LIMIT = Math.max(
  100,
  Math.min(
    5_000,
    Number(
      process.env.COCALC_PROJECT_HOST_STOP_POLICY_RECONCILE_LIMIT ?? 2_000,
    ),
  ),
);
const USER_RECONCILE_RECENT_DAYS = Math.max(
  1,
  Math.min(
    90,
    Number(process.env.COCALC_PROJECT_HOST_USER_RECONCILE_RECENT_DAYS ?? 7),
  ),
);
const STOP_POLICY_RECONCILE_RECENT_DAYS = Math.max(
  1,
  Math.min(
    90,
    Number(
      process.env.COCALC_PROJECT_HOST_STOP_POLICY_RECONCILE_RECENT_DAYS ?? 7,
    ),
  ),
);
const ROOTFS_CACHE_GC_MS = Math.max(
  60_000,
  Number(process.env.COCALC_PROJECT_HOST_ROOTFS_CACHE_GC_MS ?? 15 * 60_000),
);
const ROOTFS_SCANNER_PREPARE_MS = Math.max(
  60 * 60_000,
  Number(
    process.env.COCALC_PROJECT_HOST_ROOTFS_SCANNER_PREPARE_MS ??
      24 * 60 * 60_000,
  ),
);
const USER_DELTA_CURSOR_KEY = "users-delta-cursor";
const STOP_POLICY_DELTA_CURSOR_KEY = "stop-policy-delta-cursor";
const STORAGE_WRAPPER = "/usr/local/sbin/cocalc-runtime-storage";
const CLOUDFLARED_CONTROL_WRAPPER = "/usr/local/sbin/cocalc-cloudflared-ctl";
const CLOUDFLARED_LOGS_WRAPPER = "/usr/local/sbin/cocalc-cloudflared-logs";
const DEFAULT_RUNTIME_LOG_PATH =
  process.env.COCALC_PROJECT_HOST_LOG?.trim() ||
  process.env.DEBUG_FILE?.trim() ||
  "/mnt/cocalc/data/log";
// Answer a stop before the hub gives up on it (30 s, server/project-host/
// control.ts), so that the user sees what is going on, not a timeout.
const STOP_REPLY_MS = 25_000;
const SHUTDOWN_NOTICE_TIMEOUT_MS = Math.max(
  250,
  Number(process.env.COCALC_PROJECT_HOST_SHUTDOWN_NOTICE_TIMEOUT_MS ?? 1500),
);
const PLACEMENT_ROOTFS_CACHE_LIMIT = 128;

export interface MasterRegistrationHandle {
  stop: () => void;
  heartbeat: () => Promise<void>;
  notifyShutdown: (opts?: {
    signal?: string;
    reason?: string;
  }) => Promise<void>;
}

interface HostRegistration {
  id: string;
  name?: string;
  region?: string;
  public_url?: string;
  internal_url?: string;
  ssh_server?: string;
  sshpiperd_public_key?: string;
  project_host_auth_public_key?: string;
  status?: string;
  version?: string;
  capacity?: any;
  metadata?: any;
}

function normalizeLogLines(value?: number): number {
  const n = Number(value ?? 200);
  if (!Number.isFinite(n)) return 200;
  return Math.max(1, Math.min(5000, Math.floor(n)));
}

function normalizeSnapshotLimit(value?: number, fallback = 50): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(500, Math.floor(n)));
}

function truncateDiagnosticText(text: string, maxBytes = 512 * 1024) {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) {
    return { text, truncated: false };
  }
  const buffer = Buffer.from(text, "utf8");
  return {
    text: `[truncated to last ${maxBytes} bytes]\n${buffer.subarray(buffer.length - maxBytes).toString("utf8")}`,
    truncated: true,
  };
}

function limitLines(
  text: string,
  limit: number,
): { text: string; truncated: boolean } {
  const lines = text.split(/\r?\n/);
  if (lines.length <= limit) {
    return { text, truncated: false };
  }
  return { text: lines.slice(0, limit).join("\n"), truncated: true };
}

function keyIdentity(line: string): string {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2) return "";
  return `${parts[0]} ${parts[1]}`;
}

function isPublicKeyType(keyType: string): boolean {
  return (
    keyType.startsWith("ssh-") ||
    keyType.startsWith("ecdsa-") ||
    keyType.startsWith("sk-")
  );
}

function normalizeSshPublicKey(public_key: string): string {
  const key = `${public_key ?? ""}`.trim();
  if (!key) {
    throw new Error("public_key is empty");
  }
  if (key.includes("\n") || key.includes("\r")) {
    throw new Error("public_key must be a single line");
  }
  const parts = key.split(/\s+/);
  if (parts.length < 2 || !isPublicKeyType(parts[0])) {
    throw new Error("invalid ssh public key");
  }
  return key;
}

function normalizeHostSshUser(user?: string): string | undefined {
  const value = `${user ?? ""}`.trim();
  if (!value) return;
  if (/[\s:/\0]/.test(value)) {
    throw new Error("invalid ssh user");
  }
  return value;
}

function parsePasswdHome(raw: string, user: string): string | undefined {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(":");
    if (parts[0] !== user) continue;
    const home = `${parts[5] ?? ""}`.trim();
    if (home) return home;
  }
  return;
}

async function resolveHostSshHome(user: string): Promise<string> {
  const currentUser = process.env.USER?.trim() || userInfo().username || "";
  if (user === currentUser) {
    return process.env.HOME?.trim() || homedir();
  }
  try {
    const { stdout, exit_code } = await executeCode({
      command: "getent",
      args: ["passwd", user],
      timeout: 30,
    });
    if (!exit_code) {
      const home = parsePasswdHome(String(stdout ?? ""), user);
      if (home) return home;
    }
  } catch {
    // Fall through to /etc/passwd lookup.
  }
  try {
    const raw = await fsPromises.readFile("/etc/passwd", "utf8");
    const home = parsePasswdHome(raw, user);
    if (home) return home;
  } catch {
    // Fall through to the final error.
  }
  throw new Error(`unable to resolve home directory for ssh user '${user}'`);
}

async function hostSshContext(
  user?: string,
): Promise<{ user: string; home: string; path: string }> {
  const resolvedUser =
    normalizeHostSshUser(user) ||
    process.env.USER?.trim() ||
    userInfo().username ||
    "unknown";
  const home = await resolveHostSshHome(resolvedUser);
  return {
    user: resolvedUser,
    home,
    path: join(home, ".ssh", "authorized_keys"),
  };
}

async function readAuthorizedKeysFile(path: string): Promise<string[]> {
  try {
    const raw = await fsPromises.readFile(path, "utf8");
    return raw.split(/\r?\n/);
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

function listPublicKeys(lines: string[]): string[] {
  const keys: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2 || !isPublicKeyType(parts[0])) continue;
    keys.push(trimmed);
  }
  return keys;
}

function buildHostSshAuthorizedKeysResponse(
  ctx: { user: string; home: string; path: string },
  lines: string[],
) {
  return {
    user: ctx.user,
    home: ctx.home,
    path: ctx.path,
    keys: listPublicKeys(lines),
  };
}

async function writeAuthorizedKeysFile(
  path: string,
  lines: string[],
): Promise<void> {
  const dir = dirname(path);
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  const normalized = [...lines];
  while (normalized.length && normalized[normalized.length - 1].trim() === "") {
    normalized.pop();
  }
  const content = normalized.length ? `${normalized.join("\n")}\n` : "";
  await fsPromises.writeFile(path, content, { mode: 0o600 });
  await fsPromises.chmod(dir, 0o700).catch(() => {});
  await fsPromises.chmod(path, 0o600).catch(() => {});
}

async function listHostSshAuthorizedKeys() {
  const ctx = await hostSshContext();
  const lines = await readAuthorizedKeysFile(ctx.path);
  return buildHostSshAuthorizedKeysResponse(ctx, lines);
}

async function addHostSshAuthorizedKey(public_key: string, user?: string) {
  const key = normalizeSshPublicKey(public_key);
  const identity = keyIdentity(key);
  const ctx = await hostSshContext(user);
  const lines = await readAuthorizedKeysFile(ctx.path);
  const hasKey = lines.some((line) => keyIdentity(line) === identity);
  if (!hasKey) {
    lines.push(key);
    await writeAuthorizedKeysFile(ctx.path, lines);
  }
  return {
    ...buildHostSshAuthorizedKeysResponse(ctx, lines),
    added: !hasKey,
  };
}

async function removeHostSshAuthorizedKey(public_key: string) {
  const key = normalizeSshPublicKey(public_key);
  const identity = keyIdentity(key);
  const ctx = await hostSshContext();
  const lines = await readAuthorizedKeysFile(ctx.path);
  const kept = lines.filter((line) => keyIdentity(line) !== identity);
  const removed = kept.length !== lines.length;
  if (removed) {
    await writeAuthorizedKeysFile(ctx.path, kept);
  }
  return {
    ...(await listHostSshAuthorizedKeys()),
    removed,
  };
}

function runtimeLogPath(source?: HostRuntimeLogSource): string {
  const dataDir = dirname(DEFAULT_RUNTIME_LOG_PATH);
  switch (source) {
    case "project-host-stdio":
      return `${DEFAULT_RUNTIME_LOG_PATH}.stdio`;
    case "conat-router":
      return join(dataDir, "conat-router.log");
    case "conat-router-stdio":
      return join(dataDir, "conat-router.log.stdio");
    case "conat-persist":
      return join(dataDir, "conat-persist.log");
    case "conat-persist-stdio":
      return join(dataDir, "conat-persist.log.stdio");
    case "host-agent":
      return join(dataDir, "host-agent.log");
    case "acp-worker":
      return join(dataDir, "logs", "acp-worker.log");
    case "bootstrap-reconcile":
      return join(dataDir, "logs", "bootstrap-reconcile.log");
    case "project-host-watchdog":
      return join(dataDir, "logs", "project-host-watchdog.log");
    case "supervision-events":
      return join(dataDir, "supervision-events.jsonl");
    case "project-host":
    default:
      return DEFAULT_RUNTIME_LOG_PATH;
  }
}

async function readRuntimeLogTail(
  source?: HostRuntimeLogSource,
  lines?: number,
) {
  const tailLines = normalizeLogLines(lines);
  const runTail = async (command: string, args: string[]): Promise<string> => {
    const { stdout, stderr, exit_code } = await executeCode({
      command,
      args,
      timeout: 30,
    });
    if (exit_code) {
      throw new Error(
        `${command} failed (exit ${exit_code}): ${String(stderr ?? stdout ?? "").trim()}`,
      );
    }
    return String(stdout ?? "");
  };

  const runJournal = async ({
    label,
    args,
    fallbackArgs,
  }: {
    label: string;
    args: string[];
    fallbackArgs?: string[];
  }) => {
    const common = ["-o", "cat", "-n", String(tailLines), "--no-pager"];
    const fullArgs = [...args, ...common];
    let unprivilegedText = "";
    let unprivilegedSucceeded = false;
    try {
      unprivilegedText = await runTail("journalctl", fullArgs);
      unprivilegedSucceeded = true;
      if (unprivilegedText.trim()) {
        return {
          source: label,
          lines: tailLines,
          text: redactRuntimeLogText(unprivilegedText),
        };
      }
    } catch (err) {
      logger.debug("unprivileged journal read failed", {
        source,
        err: `${err}`,
      });
    }
    try {
      const retryArgs = fallbackArgs ? [...fallbackArgs, ...common] : fullArgs;
      const text = await runTail("sudo", ["-n", "journalctl", ...retryArgs]);
      return {
        source: label,
        lines: tailLines,
        text: redactRuntimeLogText(text),
      };
    } catch (sudoErr) {
      logger.warn("privileged journal read failed", {
        source,
        sudo_err: `${sudoErr}`,
      });
      if (unprivilegedSucceeded) {
        // An empty unprivileged result can be authoritative on installations
        // without privileged journal access configured for this service.
        return {
          source: label,
          lines: tailLines,
          text: redactRuntimeLogText(unprivilegedText),
        };
      }
      throw new Error(`failed to read runtime log '${source}': ${sudoErr}`);
    }
  };

  if (source === "cloudflared") {
    const { stdout, stderr, exit_code } = await executeCode({
      command: "/usr/bin/timeout",
      args: [
        "8",
        "sudo",
        "-n",
        CLOUDFLARED_LOGS_WRAPPER,
        String(tailLines),
        "snapshot",
      ],
      timeout: 10,
      err_on_exit: false,
    });
    const text = `${stdout ?? ""}`;
    if (exit_code && !text.trim()) {
      throw new Error(
        `cloudflared journal wrapper failed (exit ${exit_code}): ${stderr ?? ""}`,
      );
    }
    return {
      source: "journalctl:cocalc-cloudflared.service",
      lines: tailLines,
      text: redactRuntimeLogText(text),
    };
  }
  if (source === "sshd") {
    return await runJournal({
      label: "journalctl:ssh.service",
      args: ["-u", "ssh.service"],
      fallbackArgs: ["-u", "sshd.service"],
    });
  }
  if (source === "kernel") {
    return await runJournal({
      label: "journalctl:kernel",
      args: ["-k"],
    });
  }
  if (source === "podman") {
    return await runJournal({
      label: "journalctl:podman",
      args: ["-t", "podman", "-t", "pasta"],
    });
  }
  if (source === "btrfs") {
    return await runJournal({
      label: "journalctl:kernel:btrfs",
      args: ["-k", "--grep", "btrfs|BTRFS"],
    });
  }
  if (source === "systemd") {
    return await runJournal({
      label: "journalctl:systemd",
      args: ["-u", "systemd-sysctl.service", "-u", "snapd.service"],
    });
  }
  const logPath = runtimeLogPath(source);
  try {
    const text = await runTail("tail", ["-n", String(tailLines), logPath]);
    return {
      source: logPath,
      lines: tailLines,
      text: redactRuntimeLogText(text),
    };
  } catch (err) {
    try {
      const text = await runTail("sudo", [
        "-n",
        "tail",
        "-n",
        String(tailLines),
        logPath,
      ]);
      return {
        source: logPath,
        lines: tailLines,
        text: redactRuntimeLogText(text),
      };
    } catch (sudoErr) {
      logger.warn("failed to read runtime log", {
        log_path: logPath,
        err: `${err}`,
        sudo_err: `${sudoErr}`,
      });
      throw new Error(`failed to read runtime log '${logPath}': ${sudoErr}`);
    }
  }
}

async function runPodmanCommand(
  args: string[],
): Promise<{ stdout: string; stderr: string; exit_code: number }> {
  let result = await executePodman(args, {
    timeout: 30,
    err_on_exit: false,
  });
  if (result.exit_code === 0) return result;
  if (containerMissingError(String(result.stderr ?? result.stdout ?? ""))) {
    return result;
  }
  result = await executePodman(args, {
    sudo: true,
    timeout: 30,
    err_on_exit: false,
  });
  return result;
}

async function runDiagnosticCommand({
  command,
  args,
  timeout = 15,
  env,
  sudoFallback = false,
  maxBytes,
  lineLimit,
}: {
  command: string;
  args: string[];
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  sudoFallback?: boolean;
  maxBytes?: number;
  lineLimit?: number;
}): Promise<HostDiagnosticCommandOutput> {
  let executedCommand = command;
  let executedArgs = args;
  let result: { stdout: string; stderr: string; exit_code: number };
  // podman goes through its wrapper (the launch rules), never executeCode
  const run = (command: string, args: string[]) =>
    command === "podman"
      ? executePodman(args, { timeout, env, err_on_exit: false })
      : command === "sudo" && args[0] === "-n" && args[1] === "podman"
        ? executePodman(args.slice(2), {
            sudo: true,
            timeout,
            env,
            err_on_exit: false,
          })
        : executeCode({ command, args, timeout, env, err_on_exit: false });
  try {
    result = await run(command, args);
  } catch (err) {
    return diagnosticCommandError({
      command: executedCommand,
      args: executedArgs,
      err,
    });
  }
  if (result.exit_code !== 0 && sudoFallback) {
    executedCommand = "sudo";
    executedArgs = ["-n", command, ...args];
    try {
      result = await run(executedCommand, executedArgs);
    } catch (err) {
      return diagnosticCommandError({
        command: executedCommand,
        args: executedArgs,
        err,
      });
    }
  }
  const limitedStdout =
    lineLimit == null
      ? { text: String(result.stdout ?? ""), truncated: false }
      : limitLines(String(result.stdout ?? ""), lineLimit);
  const cappedStdout = truncateDiagnosticText(
    redactRuntimeLogText(limitedStdout.text),
    maxBytes,
  );
  const cappedStderr = truncateDiagnosticText(
    redactRuntimeLogText(String(result.stderr ?? "")),
    Math.min(maxBytes ?? 64 * 1024, 64 * 1024),
  );
  return {
    command: executedCommand,
    args: executedArgs,
    stdout: cappedStdout.text,
    stderr: cappedStderr.text || undefined,
    exit_code: result.exit_code ?? 0,
    truncated:
      limitedStdout.truncated ||
      cappedStdout.truncated ||
      cappedStderr.truncated,
  };
}

function diagnosticCommandError({
  command,
  args,
  err,
}: {
  command: string;
  args: string[];
  err: unknown;
}): HostDiagnosticCommandOutput {
  return {
    command,
    args,
    stdout: "",
    stderr: redactRuntimeLogText(`${err}`),
    exit_code: -1,
    truncated: false,
  };
}

async function readProcessSnapshot({
  limit,
  sort,
}: {
  limit?: number;
  sort?: "rss" | "cpu";
} = {}): Promise<HostProcessSnapshotResponse> {
  const normalizedLimit = normalizeSnapshotLimit(limit);
  const normalizedSort = sort === "cpu" ? "cpu" : "rss";
  const sortField = normalizedSort === "cpu" ? "-pcpu" : "-rss";
  return {
    limit: normalizedLimit,
    sort: normalizedSort,
    output: await runDiagnosticCommand({
      command: "ps",
      args: [
        "-eo",
        "pid,ppid,user,stat,pcpu,pmem,rss,vsz,etime,comm,args",
        `--sort=${sortField}`,
      ],
      lineLimit: normalizedLimit + 1,
    }),
  };
}

async function readNetworkSnapshot({
  limit,
}: { limit?: number } = {}): Promise<HostNetworkSnapshotResponse> {
  const normalizedLimit = normalizeSnapshotLimit(limit);
  return {
    limit: normalizedLimit,
    summary: await runDiagnosticCommand({
      command: "ss",
      args: ["-s"],
      sudoFallback: true,
    }),
    sockets: await runDiagnosticCommand({
      command: "ss",
      args: ["-tulpnH"],
      sudoFallback: true,
      lineLimit: normalizedLimit,
    }),
  };
}

async function readFilesystemSnapshot(): Promise<HostFilesystemSnapshotResponse> {
  const btrfsMount = process.env.COCALC_FILE_SERVER_MOUNTPOINT || "/mnt/cocalc";
  const response: HostFilesystemSnapshotResponse = {
    df: await runDiagnosticCommand({
      command: "df",
      args: ["-B1", "-T", "/", "/mnt/cocalc", "/mnt/cocalc/data"],
    }),
    findmnt: await runDiagnosticCommand({
      command: "findmnt",
      args: ["--json", "--bytes", "--target", btrfsMount],
    }),
  };
  response.btrfs_usage = await runDiagnosticCommand({
    command: "btrfs",
    args: ["filesystem", "usage", "-b", btrfsMount],
    sudoFallback: true,
  });
  return response;
}

async function readPodmanSnapshot({
  limit,
}: { limit?: number } = {}): Promise<HostPodmanSnapshotResponse> {
  const normalizedLimit = normalizeSnapshotLimit(limit);
  return {
    limit: normalizedLimit,
    info: await runDiagnosticCommand({
      command: "podman",
      args: ["info", "--format", "json"],
      env: podmanEnv(),
      sudoFallback: true,
    }),
    containers: await runDiagnosticCommand({
      command: "podman",
      args: ["ps", "-a", "--format", "json"],
      env: podmanEnv(),
      sudoFallback: true,
      lineLimit: normalizedLimit,
    }),
  };
}

async function runTailCommand(
  args: string[],
): Promise<{ stdout: string; stderr: string; exit_code: number }> {
  let result = await executeCode({
    command: "tail",
    args,
    timeout: 30,
    err_on_exit: false,
  });
  if (result.exit_code === 0) return result;
  result = await executeCode({
    command: "sudo",
    args: ["-n", "tail", ...args],
    timeout: 30,
    err_on_exit: false,
  });
  return result;
}

function containerMissingError(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("no such container") ||
    text.includes("no such object") ||
    text.includes("no container with name") ||
    text.includes("container not known") ||
    text.includes("cannot find container") ||
    text.includes("no container found") ||
    text.includes("does not exist") ||
    text.includes("unable to find")
  );
}

async function readConmonProjectRuntimeLogTail({
  project_id,
  container,
  lines,
}: {
  project_id: string;
  container: string;
  lines: number;
}) {
  const conmon = (await getConmonContainerProcesses()).get(container);
  if (!conmon) {
    return {
      project_id,
      container,
      lines,
      text: "",
      found: false,
      running: false,
    };
  }
  if (!conmon.log_path) {
    return {
      project_id,
      container,
      lines,
      text: "",
      found: true,
      running: true,
      reason: "workspace is running via conmon, but log path is unavailable",
    };
  }
  const logs = await runTailCommand(["-n", String(lines), conmon.log_path]);
  if (logs.exit_code !== 0) {
    const logsMessage = String(logs.stderr ?? logs.stdout ?? "").trim();
    logger.warn("failed to read conmon project runtime log", {
      project_id,
      container,
      log_path: conmon.log_path,
      message: logsMessage,
    });
    return {
      project_id,
      container,
      lines,
      text: "",
      found: true,
      running: true,
      reason:
        "workspace is running via conmon, but runtime log could not be read",
    };
  }
  return {
    project_id,
    container,
    lines,
    text: String(logs.stdout ?? ""),
    found: true,
    running: true,
    reason: "workspace is running via conmon fallback",
  };
}

async function readProjectRuntimeLogTail(project_id: string, lines?: number) {
  if (!isValidUUID(project_id)) {
    throw new Error("invalid project_id");
  }
  const tailLines = normalizeLogLines(lines);
  const container = `project-${project_id}`;

  const inspect = await runPodmanCommand([
    "inspect",
    "--format",
    "{{.State.Running}}",
    container,
  ]);
  if (inspect.exit_code !== 0) {
    const inspectMessage = String(
      inspect.stderr ?? inspect.stdout ?? "",
    ).trim();
    if (containerMissingError(inspectMessage)) {
      return await readConmonProjectRuntimeLogTail({
        project_id,
        container,
        lines: tailLines,
      });
    }
    throw new Error(
      `failed to inspect container ${container}: ${inspectMessage || `exit ${inspect.exit_code}`}`,
    );
  }

  const running =
    String(inspect.stdout ?? "")
      .trim()
      .toLowerCase() === "true";
  if (!running) {
    return {
      project_id,
      container,
      lines: tailLines,
      text: "",
      found: true,
      running: false,
    };
  }

  const logs = await runPodmanCommand([
    "logs",
    "--tail",
    String(tailLines),
    container,
  ]);
  if (logs.exit_code !== 0) {
    const logsMessage = String(logs.stderr ?? logs.stdout ?? "").trim();
    if (containerMissingError(logsMessage)) {
      const conmon = await readConmonProjectRuntimeLogTail({
        project_id,
        container,
        lines: tailLines,
      });
      if (conmon.found) return conmon;
      return conmon;
    }
    throw new Error(
      `failed to read logs for ${container}: ${logsMessage || `exit ${logs.exit_code}`}`,
    );
  }

  return {
    project_id,
    container,
    lines: tailLines,
    text: String(logs.stdout ?? ""),
    found: true,
    running: true,
  };
}

export async function startMasterRegistration({
  hostId,
  runnerId,
  host,
  port,
  masterConatToken,
  controlClient,
  waitUntilReady,
  isApplicationReady,
  stopProjectForPressure,
}: {
  hostId?: string;
  runnerId: string;
  host: string;
  port: number;
  masterConatToken?: string;
  controlClient?: ConatClient;
  waitUntilReady?: () => Promise<void>;
  isApplicationReady?: () => boolean;
  stopProjectForPressure?: (opts: {
    project_id: string;
    force?: boolean;
    pressure_zone: HostPressureZone;
    reason: string;
    shared_compute_priority?: number;
  }) => Promise<void>;
}): Promise<MasterRegistrationHandle | undefined> {
  const masterAddress = resolveProjectHostPreferredMasterConatServer();
  if (!masterAddress) {
    logger.debug("no master conat server configured; skipping registration");
    return;
  }
  assertSecureUrlOrLocal({
    url: masterAddress,
    urlName: "MASTER_CONAT_SERVER",
  });
  logger.debug("startMasterRegistration", { masterAddress });

  const stored = getRow("project-host", "host-id")?.hostId as
    | string
    | undefined;
  const resolved =
    hostId ?? process.env.PROJECT_HOST_ID ?? stored ?? randomUUID();
  if (stored !== resolved) {
    upsertRow("project-host", "host-id", { hostId: resolved });
  }
  const id = resolved;
  const name = process.env.PROJECT_HOST_NAME ?? runnerId ?? id;
  const region = process.env.PROJECT_HOST_REGION;
  const selfHostMode = (process.env.COCALC_SELF_HOST_MODE ?? "").toLowerCase();
  const isSelfHostLocal = selfHostMode === "local";
  const public_url = isSelfHostLocal
    ? undefined
    : (process.env.PROJECT_HOST_PUBLIC_URL ?? `http://${host}:${port}`);
  const internal_url = isSelfHostLocal
    ? undefined
    : (process.env.PROJECT_HOST_INTERNAL_URL ?? `http://${host}:${port}`);
  const ssh_server =
    process.env.PROJECT_HOST_SSH_SERVER ??
    process.env.COCALC_SSH_SERVER ??
    `${host}:${2222}`;

  if (isSelfHostLocal) {
    logger.debug("self-host local registration omits public/internal urls");
  }

  logger.info("registering with master", { masterAddress, id, public_url });
  let currentMasterConatToken = `${masterConatToken ?? ""}`.trim();
  const pinnedMasterConatToken =
    `${process.env.COCALC_PROJECT_HOST_MASTER_CONAT_TOKEN ?? ""}`.trim();
  const bootstrapSource = getProjectHostBootstrapConatSource({
    fallbackConatUrl: masterAddress,
  });
  if (!pinnedMasterConatToken && bootstrapSource) {
    try {
      const next = await fetchMasterConatTokenViaBootstrap(bootstrapSource);
      if (next && next !== currentMasterConatToken) {
        writeProjectHostMasterConatToken(next);
        currentMasterConatToken = next;
        logger.info("refreshed master conat token via bootstrap endpoint", {
          reason: "startup-preflight",
          token_path: getProjectHostMasterConatTokenPath(),
        });
      }
    } catch (err) {
      logger.warn(
        "failed loading master conat token via bootstrap endpoint during startup",
        {
          reason: "startup-preflight",
          token_path: getProjectHostMasterConatTokenPath(),
          err,
        },
      );
    }
  }
  if (!currentMasterConatToken) {
    const expectedTokenPath = getProjectHostMasterConatTokenPath();
    logger.warn(
      "master conat token is missing; registration/control connection may fail",
      { expectedPath: expectedTokenPath },
    );
    logger.warn(
      "master registration is waiting for a valid master conat token",
      { expectedPath: expectedTokenPath },
    );
    let stopped = false;
    let inFlight = false;
    let delegatedHandle: MasterRegistrationHandle | undefined;

    const tryStartOnceTokenAvailable = async (reason: string) => {
      if (stopped || delegatedHandle || inFlight) return;
      inFlight = true;
      try {
        const source = getProjectHostBootstrapConatSource({
          fallbackConatUrl: masterAddress,
        });
        if (!source) {
          logger.warn(
            "master token recovery source unavailable; waiting for bootstrap source",
            { reason, expectedPath: expectedTokenPath },
          );
          return;
        }
        const next = await fetchMasterConatTokenViaBootstrap(source);
        writeProjectHostMasterConatToken(next);
        logger.info("recovered master conat token before registration", {
          reason,
          token_path: expectedTokenPath,
        });
        delegatedHandle = await startMasterRegistration({
          hostId: id,
          runnerId,
          host,
          port,
          masterConatToken: next,
          controlClient,
          waitUntilReady,
          isApplicationReady,
          stopProjectForPressure,
        });
      } catch (err) {
        logger.warn(
          "failed recovering master conat token before registration",
          {
            reason,
            expectedPath: expectedTokenPath,
            err,
          },
        );
      } finally {
        inFlight = false;
      }
    };

    const retryTimer = setInterval(
      () => void tryStartOnceTokenAvailable("startup-retry"),
      MASTER_CONAT_MISSING_PROBE_MS,
    );
    retryTimer.unref?.();
    void tryStartOnceTokenAvailable("startup");

    const stopPendingStartup = () => {
      stopped = true;
      clearInterval(retryTimer);
      delegatedHandle?.stop();
    };
    return {
      stop: stopPendingStartup,
      async heartbeat() {
        await delegatedHandle?.heartbeat();
      },
      async notifyShutdown(opts) {
        await delegatedHandle?.notifyShutdown(opts);
      },
    };
  }

  const client = connectToConat({
    address: masterAddress,
    inboxPrefix: inboxPrefix({ host_id: id }),
    auth: (cb) => {
      if (currentMasterConatToken) {
        cb({ bearer: currentMasterConatToken });
      } else {
        cb({});
      }
    },
  });

  // Stable sshpiperd keypair for inbound SSH ingress.
  const sshpiperdKey = ensureSshpiperdKey(id);
  setSshpiperdPublicKey(id, sshpiperdKey.publicKey);

  const registry = createHostRegistryClient({ client });
  const runtimeHealth = createProjectHostRuntimeHealthMonitor({
    isApplicationReady: isApplicationReady ?? (() => true),
  });
  const getPodmanSnapshot = createCachedPodmanSnapshotReader({
    capture: async (limit) => await readPodmanSnapshot({ limit }),
    runRuntimeDiagnostic: runtimeHealth.runRuntimeDiagnostic,
  });

  const awaitRuntimeReadyForControl = async (op: string) => {
    await awaitReadyForControl(op, waitUntilReady);
    await runtimeHealth.assertReady();
  };

  let syntheticRuntimeProbeInflight:
    | Promise<{
        project_id: string;
        started_at: string;
        finished_at: string;
        duration_ms: number;
      }>
    | undefined;
  let latestCloudflaredDiagnostic:
    | Awaited<ReturnType<typeof collectCloudflaredDiagnosticSnapshot>>
    | undefined;
  let cloudflaredDiagnosticInflight:
    | Promise<Awaited<ReturnType<typeof collectCloudflaredDiagnosticSnapshot>>>
    | undefined;
  let cloudflaredDiagnosticStartedAt = 0;

  const refreshCloudflaredDiagnostic = async ({
    force = false,
  }: { force?: boolean } = {}) => {
    if (cloudflaredDiagnosticInflight) {
      return await cloudflaredDiagnosticInflight;
    }
    if (
      !force &&
      latestCloudflaredDiagnostic &&
      Date.now() - cloudflaredDiagnosticStartedAt < 60_000
    ) {
      return latestCloudflaredDiagnostic;
    }
    cloudflaredDiagnosticStartedAt = Date.now();
    cloudflaredDiagnosticInflight = collectCloudflaredDiagnosticSnapshot({
      execute: async (command, args) =>
        await executeCode({
          command,
          args,
          timeout: 8,
          err_on_exit: false,
        }),
      readJournal: async () =>
        (await readRuntimeLogTail("cloudflared", 80)).text,
    });
    try {
      latestCloudflaredDiagnostic = await cloudflaredDiagnosticInflight;
      return latestCloudflaredDiagnostic;
    } finally {
      cloudflaredDiagnosticInflight = undefined;
    }
  };

  const startProjectRequest = async (
    opts: Parameters<HostControlApi["startProject"]>[0],
    skip_if_running: boolean,
  ) => {
    await awaitRuntimeReadyForControl(
      skip_if_running ? "startProjectIdempotent" : "startProject",
    );
    if (!hubApi.projects?.start) {
      throw Error("start not available");
    }
    const status = await hubApi.projects.start({
      ...opts,
      account_id,
      skip_if_running,
    } as any);
    return {
      project_id: opts.project_id,
      state: (status as any)?.state,
      phase_timings_ms: (status as any)?.phase_timings_ms,
    };
  };

  // Control plane for this host (master can ask us to create/start/stop projects).
  const agentRpcService = async () => {
    await awaitReadyForControl("agentRpc", waitUntilReady);
    if (!controlClient) throw new Error("host messaging transport unavailable");
    const { createLocalAgentRpcService } =
      await import("@cocalc/lite/hub/acp/agent-rpc-service");
    const { ensureProjectContainerRunning } =
      await import("./codex/codex-project");
    return createLocalAgentRpcService(controlClient, hubApi.agent, (e) =>
      ensureProjectContainerRunning({
        projectId: e.target.project_id,
        accountId: e.account_id,
        timeout: Math.max(1, e.deadline - Date.now()),
      }),
    );
  };
  const controlImpl: HostControlApi = {
    async verifyActiveAcpConnectorTurn(opts) {
      await awaitReadyForControl(
        "verifyActiveAcpConnectorTurn",
        waitUntilReady,
      );
      const { verifyActiveAcpConnectorTurn } =
        await import("@cocalc/lite/hub/sqlite/acp-turns");
      const lease = verifyActiveAcpConnectorTurn({
        key: {
          project_id: opts.project_id,
          path: opts.path,
          message_date: opts.message_date,
        },
        account_id: opts.account_id,
        message_id: opts.message_id,
        thread_id: opts.thread_id,
      });
      return {
        owner_instance_id: lease.owner_instance_id,
        started_at: lease.started_at,
      };
    },
    async prepareAgentRpcAttachments(envelope) {
      return (await agentRpcService()).prepareAttachments(envelope);
    },
    async cancelAgentRpcAttachments(envelope) {
      await (await agentRpcService()).cancelAttachments(envelope);
    },
    async submitAgentRpc(envelope, files) {
      return (await agentRpcService()).submit(envelope, files);
    },
    async inspectAgentRpc(opts) {
      await awaitReadyForControl("inspectAgentRpc", waitUntilReady);
      if (!controlClient)
        throw new Error("host messaging transport unavailable");
      const { createLocalAgentRpcService } =
        await import("@cocalc/lite/hub/acp/agent-rpc-service");
      return createLocalAgentRpcService(controlClient, hubApi.agent).inspect(
        opts.source,
        opts.request,
        opts.account_id,
      );
    },
    async withdrawAgentRpc(opts) {
      await awaitReadyForControl("withdrawAgentRpc", waitUntilReady);
      if (!controlClient)
        throw new Error("host messaging transport unavailable");
      const { createLocalAgentRpcService } =
        await import("@cocalc/lite/hub/acp/agent-rpc-service");
      return createLocalAgentRpcService(controlClient, hubApi.agent).withdraw(
        opts.source,
        opts.request,
        opts.account_id,
      );
    },
    async runAgentSensor(opts) {
      await awaitReadyForControl("runAgentSensor", waitUntilReady);
      const { runSensor } = await import("./sensors");
      return await runSensor(opts);
    },
    async deliverAgentSensorWake(opts) {
      await awaitReadyForControl("deliverAgentSensorWake", waitUntilReady);
      if (!controlClient)
        return { not_sent: "host messaging transport unavailable" };
      const { deliverSensorWake } =
        await import("@cocalc/lite/hub/acp/sensor-wake");
      const { ensureProjectContainerRunning } =
        await import("./codex/codex-project");
      return await deliverSensorWake(controlClient, opts, () =>
        ensureProjectContainerRunning({
          projectId: opts.authorization.project_id,
          accountId: opts.account_id,
          timeout: 120_000,
        }),
      );
    },
    async deliverAgentRpcReport(opts) {
      await awaitReadyForControl("deliverAgentRpcReport", waitUntilReady);
      if (!controlClient)
        return { not_sent: "host messaging transport unavailable" };
      const projectId = opts.report.authorization.source.project_id;
      if (!projectId) return { not_sent: "the sender is not a project agent" };
      const { deliverAgentRpcReport } =
        await import("@cocalc/lite/hub/acp/agent-rpc-report");
      const { ensureProjectContainerRunning } =
        await import("./codex/codex-project");
      return await deliverAgentRpcReport(controlClient, opts, () =>
        ensureProjectContainerRunning({
          projectId,
          accountId: opts.account_id,
          timeout: 120_000,
        }),
      );
    },
    async applyExamRun(opts) {
      await awaitReadyForControl("applyExamRun", waitUntilReady);
      return await applyExamRunLocal(opts);
    },
    async getExamRunStatus(opts) {
      await awaitReadyForControl("getExamRunStatus", waitUntilReady);
      return getExamRunStatusLocal(opts);
    },
    async openExamRun(opts) {
      await awaitReadyForControl("openExamRun", waitUntilReady);
      return openExamRunLocal(opts);
    },
    async updateExamRunDeadline(opts) {
      await awaitReadyForControl("updateExamRunDeadline", waitUntilReady);
      return updateExamRunDeadlineLocal(opts);
    },
    async increaseExamRunCapacity(opts) {
      await awaitReadyForControl("increaseExamRunCapacity", waitUntilReady);
      return increaseExamRunCapacityLocal(opts);
    },
    async rotateExamRunToken(opts) {
      await awaitReadyForControl("rotateExamRunToken", waitUntilReady);
      return rotateExamRunTokenLocal(opts);
    },
    async closeAndCleanupExamRun(opts) {
      await awaitReadyForControl("closeAndCleanupExamRun", waitUntilReady);
      return await closeAndCleanupExamRunLocal(opts);
    },
    async probePublicRouteOrigin() {
      await awaitReadyForControl("probePublicRouteOrigin", waitUntilReady);
      const startedAt = Date.now();
      const localHost = ["0.0.0.0", "::", "[::]"].includes(host)
        ? "127.0.0.1"
        : host;
      const urlHost = localHost.includes(":")
        ? `[${localHost.replace(/^\[|\]$/g, "")}]`
        : localHost;
      const url = `http://${urlHost}:${port}/healthz`;
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(3_000),
        });
        const body = (await response.json()) as Record<string, any>;
        return {
          ok: response.ok && body.ready === true,
          checked_at: new Date().toISOString(),
          duration_ms: Date.now() - startedAt,
          status: response.status,
          ready: body.ready === true,
          pid: Number.isInteger(body.pid) ? body.pid : undefined,
          activity: body.activity,
          event_loop: body.event_loop,
          process: body.process,
        };
      } catch (err) {
        return {
          ok: false,
          checked_at: new Date().toISOString(),
          duration_ms: Date.now() - startedAt,
          error: `${err}`,
        };
      }
    },
    async restartCloudflared({ reason, claim_id }) {
      await awaitReadyForControl("restartCloudflared", waitUntilReady);
      if (reason !== "public-route-probe" || !isValidUUID(claim_id)) {
        throw new Error("invalid cloudflared restart request");
      }
      const before = await refreshCloudflaredDiagnostic({ force: true });
      logger.warn("restarting cloudflared after public route probe failures", {
        reason,
        claim_id,
        diagnostic: cloudflaredHeartbeatSummary(before),
      });
      const startedAt = Date.now();
      const { stdout, stderr, exit_code } = await executeCode({
        command: "sudo",
        args: ["-n", CLOUDFLARED_CONTROL_WRAPPER, "restart"],
        timeout: 45,
        err_on_exit: false,
      });
      if (exit_code) {
        throw new Error(
          `cloudflared restart failed (exit ${exit_code}): ${stderr || stdout || ""}`.trim(),
        );
      }
      const finishedAt = Date.now();
      let after = await refreshCloudflaredDiagnostic({ force: true });
      for (let attempt = 0; attempt < 5; attempt++) {
        if ((after.ready?.ready_connections ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        after = await refreshCloudflaredDiagnostic({ force: true });
      }
      logger.info("cloudflared restart completed", {
        reason,
        claim_id,
        duration_ms: finishedAt - startedAt,
        diagnostic: cloudflaredHeartbeatSummary(after),
      });
      return {
        ok: true,
        started_at: new Date(startedAt).toISOString(),
        finished_at: new Date(finishedAt).toISOString(),
        duration_ms: finishedAt - startedAt,
        before,
        after,
      };
    },
    async probeClaudeSubscriptionUsage({
      project_id,
      account_id,
      credential_id,
    }) {
      await awaitReadyForControl(
        "probeClaudeSubscriptionUsage",
        waitUntilReady,
      );
      const { probeClaudeSubscriptionUsage } =
        await import("./acp/claude-usage-probe");
      return await probeClaudeSubscriptionUsage({
        projectId: project_id,
        accountId: account_id,
        credentialId: credential_id,
      });
    },
    async runSyntheticRuntimeProbe() {
      await awaitReadyForControl("runSyntheticRuntimeProbe", waitUntilReady);
      if (syntheticRuntimeProbeInflight) {
        return await syntheticRuntimeProbeInflight;
      }
      const startedAt = Date.now();
      syntheticRuntimeProbeInflight = (async () => {
        try {
          const fn = (hubApi.projects as any)?.runSyntheticRuntimeProbe;
          if (typeof fn !== "function") {
            throw new Error("synthetic runtime probe is not available");
          }
          const result = await fn();
          runtimeHealth.recordSyntheticProbe({ startedAt });
          return result;
        } catch (err) {
          runtimeHealth.recordSyntheticProbe({ startedAt, error: err });
          throw err;
        }
      })();
      try {
        return await syntheticRuntimeProbeInflight;
      } finally {
        syntheticRuntimeProbeInflight = undefined;
      }
    },
    async createProject(opts) {
      if (opts.start || opts.ensure_volume !== false) {
        await awaitRuntimeReadyForControl("createProject");
      }
      if (!hubApi.projects?.createProject) {
        throw Error("createProject not available");
      }
      const project_id = await hubApi.projects.createProject({
        ...opts,
        account_id,
      } as any);
      return { project_id };
    },
    async startProject(opts) {
      return await startProjectRequest(opts, false);
    },
    async startProjectIdempotent(opts) {
      return await startProjectRequest(opts, true);
    },
    async stopProject({
      project_id,
      runtime_lifecycle_revision,
      resume_agent_turns,
    }) {
      const deadline = Date.now() + STOP_REPLY_MS;
      await replyWithin(
        awaitRuntimeReadyForControl("stopProject"),
        STOP_REPLY_MS,
        "the project's host is still starting up; try again in a few minutes",
      );
      if (!hubApi.projects?.stop) {
        throw Error("stop not available");
      }
      const left = Math.max(1, deadline - Date.now());
      const status = await replyWithin(
        hubApi.projects.stop({
          account_id,
          project_id,
          runtime_lifecycle_revision,
          require_runtime_lifecycle_revision: true,
          resume_agent_turns: resume_agent_turns === true,
          // a little earlier, since its error says what it waited for
          max_wait_ms: Math.max(1, left - 1_000),
        } as any),
        left,
        "the project is still stopping, which takes longer than usual; it continues on its host, so try again in a few minutes",
      );
      return { project_id, state: (status as any)?.state };
    },
    async getProjectStatus({ project_id }) {
      await awaitRuntimeReadyForControl("getProjectStatus");
      if (!(hubApi.projects as any)?.status) {
        throw Error("status not available");
      }
      const status = await (hubApi.projects as any).status({
        account_id,
        project_id,
      });
      return {
        project_id,
        state: (status as any)?.state,
        http_port: (status as any)?.http_port,
        ssh_port: (status as any)?.ssh_port,
        project_bundle_version: (status as any)?.project_bundle_version,
        tools_version: (status as any)?.tools_version,
        phase_timings_ms: (status as any)?.phase_timings_ms,
      };
    },
    async updateAuthorizedKeys({
      project_id,
      authorized_keys,
      runtime_lifecycle_revision,
    }) {
      await updateAuthorizedKeys({
        project_id,
        authorized_keys,
        runtime_lifecycle_revision,
      });
    },
    async updateProjectUsers({
      project_id,
      users,
      runtime_lifecycle_revision,
      users_revision,
      content_epoch,
    }) {
      await updateProjectUsers({
        project_id,
        users,
        runtime_lifecycle_revision,
        users_revision,
        content_epoch,
      });
    },
    async dropComputer({ computer_id }) {
      dropComputer(computer_id);
    },
    async updateProjectRunQuota({ project_id, run_quota, run_quota_revision }) {
      await awaitReadyForControl("updateProjectRunQuota", waitUntilReady);
      const previousRunQuota = getProject(project_id)?.run_quota;
      const previousPolicy =
        previousRunQuota == null
          ? undefined
          : projectNetworkPolicyFromRunQuota(previousRunQuota);
      upsertProject({ project_id, run_quota, run_quota_revision });
      const state = getProject(project_id)?.state;
      if (state !== "running" && state !== "starting") {
        return { status: "not_running" };
      }
      const policy = projectNetworkPolicyFromRunQuota(run_quota);
      try {
        await setProjectNetworkPolicy({ project_id, policy });
      } catch (err) {
        if (policy === "disabled" && hubApi.projects?.stop) {
          logger.error(
            "failed to disable project network access; stopping runtime",
            { project_id, err: `${err}` },
          );
          try {
            await hubApi.projects.stop({ project_id, force: true });
          } catch (stopErr) {
            logger.error(
              "failed to stop runtime after network policy failure",
              { project_id, err: `${stopErr}` },
            );
          }
        }
        throw err;
      }
      if (policy === "disabled" && previousPolicy !== "disabled") {
        logger.warn(
          "network entitlement revoked; stopping runtime to close established connections",
          { project_id },
        );
        await hubApi.projects.stop({ project_id, force: true });
        return { status: "not_running" };
      }
      if (state !== "running") {
        return { status: "not_running" };
      }
      return await reconcileProjectCgroup({
        project_id,
        config: runnerConfigFromQuota(run_quota),
        force: true,
      });
    },
    async syncProjectSecretsCache({ project_id, cache }) {
      await awaitReadyForControl("syncProjectSecretsCache", waitUntilReady);
      const synced = syncProjectSecretsCacheLocal({
        project_id,
        cache,
      });
      upsertProject({ project_id, secret_names: synced.secret_names });
      if (!synced.accepted) {
        return { status: "stale_ignored", ...synced };
      }
      if (synced.materialized_generation >= synced.cached_generation) {
        return { status: "already_current", ...synced };
      }
      try {
        const secrets = getCachedProjectSecretsForRuntime({ project_id });
        if (secrets == null) {
          throw new Error("project secrets cache key is unavailable");
        }
        const status = await refreshProjectSecretsHostPath({
          project_id,
          secrets,
        });
        if (status === "updated_live") {
          const state = markProjectSecretsCacheMaterialized({
            project_id,
            generation: synced.cached_generation,
          });
          return {
            status,
            secret_names: synced.secret_names,
            ...state,
          };
        }
        return { status, ...synced };
      } catch (err) {
        logger.warn("live project secrets refresh failed", {
          project_id,
          cached_generation: synced.cached_generation,
          err: `${err}`,
        });
        return {
          status: "retry_pending",
          ...synced,
          error_code: "refresh_failed",
        };
      }
    },
    async setupProjectSecretSshKey(opts) {
      await awaitReadyForControl("setupProjectSecretSshKey", waitUntilReady);
      return await setupProjectSecretSshKey(opts);
    },
    async applyPendingCopies({ project_id, limit }) {
      await awaitReadyForControl("applyPendingCopies", waitUntilReady);
      const claimed = await applyPendingCopies({ project_id, limit });
      return { claimed };
    },
    async deleteProjectData({ project_id }) {
      await awaitReadyForControl("deleteProjectData", waitUntilReady);
      await deleteVolume(project_id);
      deleteProjectLocal(project_id);
    },
    async deleteProjectDataAfterBackup({
      project_id,
      expected_backup_id,
      expected_generation,
    }) {
      await awaitReadyForControl(
        "deleteProjectDataAfterBackup",
        waitUntilReady,
      );
      await deleteVolume(project_id, {
        expected_archive_backup_id: expected_backup_id,
        expected_archive_generation: expected_generation,
      });
      deleteProjectLocal(project_id);
    },
    async releaseProjectDataArchiveFreeze({ project_id, expected_generation }) {
      await awaitReadyForControl(
        "releaseProjectDataArchiveFreeze",
        waitUntilReady,
      );
      return await releaseProjectArchiveFreeze(project_id, expected_generation);
    },
    upgradeSoftware,
    async stageProjectHostArtifact({ version, base_url, retention_policy }) {
      return await upgradeSoftware({
        targets: [{ artifact: "project-host", version }],
        base_url,
        restart_project_host: false,
        activate_project_host: false,
        retention_policy,
      });
    },
    async growBtrfs({ disk_gb }) {
      const args = ["-n", STORAGE_WRAPPER, "grow-btrfs"];
      if (disk_gb != null) args.push(String(disk_gb));
      const { stdout, stderr, exit_code } = await executeCode({
        command: "sudo",
        args,
        timeout: 60,
      });
      if (exit_code) {
        throw new Error(
          `grow-btrfs failed (exit ${exit_code}): ${stderr || stdout || ""}`.trim(),
        );
      }
      return { ok: true };
    },
    async growSharedScratch({ disk_gb }) {
      const args = ["-n", STORAGE_WRAPPER, "grow-shared-scratch"];
      if (disk_gb != null) args.push(String(disk_gb));
      const { stdout, stderr, exit_code } = await executeCode({
        command: "sudo",
        args,
        timeout: 60,
      });
      if (exit_code) {
        throw new Error(
          `grow-shared-scratch failed (exit ${exit_code}): ${stderr || stdout || ""}`.trim(),
        );
      }
      return { ok: true };
    },
    async unmountSharedScratch() {
      const { stdout, stderr, exit_code } = await executeCode({
        command: "sudo",
        args: ["-n", STORAGE_WRAPPER, "unmount-shared-scratch"],
        timeout: 60,
      });
      if (exit_code) {
        throw new Error(
          `unmount-shared-scratch failed (exit ${exit_code}): ${stderr || stdout || ""}`.trim(),
        );
      }
      return { ok: true };
    },
    async getRuntimeLog({ lines, source }) {
      return await readRuntimeLogTail(source, lines);
    },
    async getProcessSnapshot(opts) {
      return await readProcessSnapshot(opts);
    },
    async getAbuseProcessSnapshot(
      opts,
    ): Promise<HostAbuseProcessSnapshotResponse> {
      return await collectAbuseProcessSnapshot(opts);
    },
    async getAbuseFilesystemSnapshot(
      opts,
    ): Promise<HostAbuseFilesystemSnapshotResponse> {
      return await collectAbuseFilesystemSnapshot(opts);
    },
    async getNetworkSnapshot(opts) {
      return await readNetworkSnapshot(opts);
    },
    async getFilesystemSnapshot() {
      return await readFilesystemSnapshot();
    },
    async getPodmanSnapshot(opts) {
      return await getPodmanSnapshot(normalizeSnapshotLimit(opts?.limit));
    },
    async getProjectRuntimeLog({ project_id, lines }) {
      return await readProjectRuntimeLogTail(project_id, lines);
    },
    async startRootfsBuild(opts) {
      await awaitReadyForControl("startRootfsBuild", waitUntilReady);
      return await startRootfsBuildOnHost(opts);
    },
    async getRootfsBuildStatus(opts) {
      return await getRootfsBuildStatusOnHost(opts);
    },
    async getRootfsBuildLog(opts) {
      return await getRootfsBuildLogOnHost(opts);
    },
    async cancelRootfsBuild(opts) {
      return await cancelRootfsBuildOnHost(opts);
    },
    async listRootfsImages() {
      return await listRootfsCacheEntries();
    },
    async pullRootfsImage({ image }) {
      return await pullRootfsCacheEntry(image, {
        awaitRegionalReplication: true,
      });
    },
    async deleteRootfsImage({ image }) {
      return await deleteRootfsCacheEntry(image);
    },
    async scanRootfsRelease(opts) {
      await awaitReadyForControl("scanRootfsRelease", waitUntilReady);
      const image = opts.target.runtime_image;
      await Promise.all([
        pullRootfsCacheEntry(image, {
          awaitRegionalReplication: true,
        }),
        ensureRootfsTrivyScannerPrepared({
          trivy_cache_dir: opts.trivy_cache_dir,
          scanner_image: opts.scanner_image,
          timeout_ms: opts.timeout_ms,
          memory_limit: opts.memory_limit,
          cpu_limit: opts.cpu_limit,
          tmpfs_size: opts.tmpfs_size,
        }),
      ]);
      const result = await runRootfsTrivyScan({
        scan_run_id: opts.scan_run_id,
        target: opts.target,
        rootfs_path: imageCachePath(image),
        trivy_cache_dir: opts.trivy_cache_dir,
        scanner_image: opts.scanner_image,
        timeout_ms: opts.timeout_ms,
        max_target_bytes: opts.max_target_bytes,
        max_report_bytes: opts.max_report_bytes,
        memory_limit: opts.memory_limit,
        cpu_limit: opts.cpu_limit,
        tmpfs_size: opts.tmpfs_size,
      });
      return {
        summary: result.summary,
        duration_ms: result.duration_ms,
        report_json: result.report_json,
        report: {
          bytes: result.report.bytes,
          compressed_bytes: result.report.compressed_bytes,
          sha256: result.report.sha256,
        },
      };
    },
    async scanProjectRootfs(opts) {
      await awaitReadyForControl("scanProjectRootfs", waitUntilReady);
      const rootfsPath = getRootfsMountpoint(opts.project_id);
      try {
        await fsPromises.access(rootfsPath);
      } catch {
        throw new Error(
          `project '${opts.project_id}' RootFS mount path is not available on this host`,
        );
      }
      if (!(await isRootfsMounted({ project_id: opts.project_id }))) {
        throw new Error(
          `project '${opts.project_id}' RootFS is not mounted on this host; start the project before scanning`,
        );
      }
      await ensureRootfsTrivyScannerPrepared({
        trivy_cache_dir: opts.trivy_cache_dir,
        scanner_image: opts.scanner_image,
        timeout_ms: opts.timeout_ms,
        memory_limit: opts.memory_limit,
        cpu_limit: opts.cpu_limit,
        tmpfs_size: opts.tmpfs_size,
      });
      const result = await runRootfsTrivyScan({
        scan_run_id: opts.scan_run_id,
        target: opts.target,
        rootfs_path: rootfsPath,
        trivy_cache_dir: opts.trivy_cache_dir,
        scanner_image: opts.scanner_image,
        timeout_ms: opts.timeout_ms,
        max_target_bytes: opts.max_target_bytes,
        max_report_bytes: opts.max_report_bytes,
        memory_limit: opts.memory_limit,
        cpu_limit: opts.cpu_limit,
        tmpfs_size: opts.tmpfs_size,
      });
      return {
        summary: result.summary,
        duration_ms: result.duration_ms,
        report_json: result.report_json,
        report: {
          bytes: result.report.bytes,
          compressed_bytes: result.report.compressed_bytes,
          sha256: result.report.sha256,
        },
      };
    },
    async listHostSshAuthorizedKeys() {
      return await listHostSshAuthorizedKeys();
    },
    async addHostSshAuthorizedKey({ public_key, user }) {
      return await addHostSshAuthorizedKey(public_key, user);
    },
    async removeHostSshAuthorizedKey({ public_key }) {
      return await removeHostSshAuthorizedKey(public_key);
    },
    async getBackupExecutionStatus() {
      return await getBackupExecutionStatus();
    },
    async querySqlite(opts) {
      return querySqlite(opts);
    },
    async invalidateBackupConfig({ project_id } = {}) {
      return invalidateBackupConfigReply(
        await invalidateBackupConfig(project_id),
      );
    },
    async getManagedComponentStatus() {
      return getManagedComponentStatus();
    },
    async getInstalledRuntimeArtifacts(opts) {
      return getInstalledRuntimeArtifacts(opts);
    },
    async getHostAgentStatus() {
      return readHostAgentState();
    },
    async rolloutManagedComponents(opts) {
      return await rolloutManagedComponents(opts);
    },
    async inspectStaticAppPath({ project_id, url }) {
      const match = await matchAppRequest({ project_id, url });
      const inspection = await inspectStaticAppRequest({
        project_id,
        match,
      });
      if (!inspection) {
        throw new Error("static app path not found");
      }
      return inspection;
    },
    async buildRootfsImageManifest({ image }) {
      return await buildCachedRootfsManifest(image);
    },
    async buildProjectRootfsManifest({ project_id }) {
      return await buildProjectRootfsManifest(project_id);
    },
  };

  const controlService = createHostControlService({
    host_id: id,
    client,
    impl: controlImpl,
  });
  const localControlService =
    controlClient && controlClient !== client
      ? createHostControlService({
          host_id: id,
          client: controlClient,
          impl: controlImpl,
        })
      : undefined;
  if (localControlService) {
    logger.info("started host control service on local conat router", {
      host_id: id,
    });
  }

  const basePayload: HostRegistration = {
    id,
    name,
    region,
    public_url,
    internal_url,
    ssh_server,
    sshpiperd_public_key: sshpiperdKey.publicKey,
    metadata: buildHostBaseMetadata({
      runnerId,
      host_session_id: randomUUID(),
      host_boot_id: readHostBootId(),
      host_session_started_at: new Date().toISOString(),
      host_boot_started_at: new Date(
        Date.now() - uptime() * 1000,
      ).toISOString(),
      host_cpu_count: availableParallelism(),
      host_ram_gb: Math.max(1, Math.round(totalmem() / 1024 ** 3)),
    }),
  };

  setMasterStatusClient({
    client,
    host_id: id,
    host: {
      public_url,
      internal_url,
      ssh_server,
    },
  });

  const hostMetrics = startHostMetricsCollector();
  let placementSnapshot:
    | {
        observed_at: string;
        cached_rootfs_images: string[];
        rootfs_cache_truncated: boolean;
      }
    | undefined;
  const refreshPlacementSnapshot = async () => {
    const images = await listRootfsCacheImageNames();
    placementSnapshot = {
      observed_at: new Date().toISOString(),
      cached_rootfs_images: images.slice(0, PLACEMENT_ROOTFS_CACHE_LIMIT),
      rootfs_cache_truncated: images.length > PLACEMENT_ROOTFS_CACHE_LIMIT,
    };
  };
  let stopPolicyMirrorReady = false;
  let pressureController:
    | ReturnType<typeof startHostPressureController>
    | undefined;

  const maybeStartPressureController = () => {
    if (
      pressureController ||
      !stopPolicyMirrorReady ||
      !stopProjectForPressure
    ) {
      return;
    }
    startPressurePolicyRefresh();
    pressureController = startHostPressureController({
      refreshMetrics: hostMetrics.refresh,
      getCurrentMetrics: hostMetrics.getCurrentSnapshot,
      stopProject: stopProjectForPressure,
      readAgentTurns: ({ now }) => readAgentTurns({ now }),
      reportPressureAction: async (opts) => {
        await registry.reportProjectPressureAction({
          host_id: id,
          host_name: name,
          ...opts,
        });
      },
    });
    logger.info("started host-local pressure controller");
  };

  const buildPayload = (): HostRegistration => {
    const versions = getSoftwareVersions();
    const softwareInventory = getInstalledRuntimeArtifacts();
    const observedComponents = getManagedComponentStatus();
    let oldestQueuedAt: number | undefined;
    try {
      oldestQueuedAt = oldestQueuedAcpJobTimestamp();
    } catch (err) {
      logger.warn("failed reading oldest queued ACP job for host health", {
        err,
      });
    }
    const acpWorkerHealth = getProjectHostAcpWorkerHealth({
      dataDir: data,
      oldestQueuedAt,
    });
    const rootfsScanner = getRootfsTrivyScannerProvisioningStatus();
    const hostAgentState = readHostAgentState();
    const currentMetrics = hostMetrics.getCurrentSnapshot();
    const fileServerStatus = getFileServerRuntimeStatus();
    const reportedAt = new Date();
    const pressureState: HostPressureState | undefined =
      pressureController?.getCurrentState();
    const bootstrapLifecycle = getBootstrapLifecycle();
    return {
      ...basePayload,
      version: versions.project_host ?? basePayload.version,
      metadata: buildHostReportMetadata({
        base: basePayload.metadata,
        cloudflared: cloudflaredHeartbeatSummary(latestCloudflaredDiagnostic),
        host_uptime_s: Math.max(0, Math.floor(uptime())),
        currentMetrics,
        pressureState,
        placementSnapshot,
        bootstrapLifecycle,
        host_agent: hostAgentState,
        runtime_health: runtimeHealth.getSnapshot(),
        acp_worker_health: acpWorkerHealth,
        bees: fileServerStatus?.bees,
        host_integrity: getHostIntegrity(),
        // one time for both reports, so they are bound to this heartbeat
        runtime_uid_mode: runtimeUidModeHeartbeat(reportedAt),
        oci_runtime: ociRuntimeHeartbeat(reportedAt),
        observed_components: observedComponents,
        rootfs_scanner: rootfsScanner,
        software: versions,
        software_inventory: softwareInventory,
        agent_rpc_report_version: AGENT_RPC_REPORT_VERSION,
        content_origin_domain: getProjectContentDomain(),
      }),
    };
  };

  const send = async (fn: "register" | "heartbeat") => {
    await runtimeHealth.refresh();
    try {
      await refreshPlacementSnapshot();
    } catch (err) {
      logger.debug("unable to refresh placement cache inventory", { err });
    }
    await refreshHostIntegrity();
    void refreshCloudflaredDiagnostic().catch((err) => {
      logger.debug("cloudflared diagnostic refresh failed", { err });
    });
    const payload = buildPayload();
    const started = Date.now();
    try {
      await registry[fn](payload);
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: fn,
        args: [payload],
        duration_ms: Date.now() - started,
      });
    } catch (err) {
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: fn,
        args: [payload],
        error: true,
        duration_ms: Date.now() - started,
      });
      logger.warn(`failed to ${fn} host`, { err });
    }
  };

  const notifyShutdown = async (opts?: {
    signal?: string;
    reason?: string;
  }) => {
    const request = {
      host_id: id,
      host_session_id: `${basePayload.metadata?.host_session_id ?? ""}`.trim(),
      signal:
        typeof opts?.signal === "string" && opts.signal.trim()
          ? opts.signal.trim()
          : undefined,
      reason:
        typeof opts?.reason === "string" && opts.reason.trim()
          ? opts.reason.trim()
          : "process-signal",
    };
    try {
      await Promise.race([
        registry.shutdownNotice(request),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("shutdown notice timed out")),
            SHUTDOWN_NOTICE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      logger.warn("failed to send shutdown notice", {
        err,
        host_id: id,
        signal: request.signal,
        reason: request.reason,
      });
    }
  };

  const getUserDeltaCursor = (): number => {
    const row = getRow("project-host", USER_DELTA_CURSOR_KEY);
    const value = Number((row as any)?.cursor_ms ?? 0);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };

  const setUserDeltaCursor = (cursor_ms: number) => {
    upsertRow("project-host", USER_DELTA_CURSOR_KEY, {
      cursor_ms: Math.max(0, Math.floor(cursor_ms)),
      updated_at: Date.now(),
    });
  };

  const getStopPolicyDeltaCursor = (): number => {
    const row = getRow("project-host", STOP_POLICY_DELTA_CURSOR_KEY);
    const value = Number((row as any)?.cursor_ms ?? 0);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };

  const setStopPolicyDeltaCursor = (cursor_ms: number) => {
    upsertRow("project-host", STOP_POLICY_DELTA_CURSOR_KEY, {
      cursor_ms: Math.max(0, Math.floor(cursor_ms)),
      updated_at: Date.now(),
    });
  };

  const applyUserRows = async (
    rows: Array<{
      project_id: string;
      users: any;
      runtime_lifecycle_revision: number;
      users_revision?: number;
      content_epoch?: number;
      updated_ms: number;
    }>,
  ): Promise<number> => {
    let applied = 0;
    for (const row of rows) {
      const project_id = `${row?.project_id ?? ""}`.trim();
      if (!project_id) continue;
      try {
        await updateProjectUsers({
          project_id,
          users: row?.users ?? {},
          runtime_lifecycle_revision: Number(
            row?.runtime_lifecycle_revision ?? 0,
          ),
          users_revision:
            row?.users_revision == null
              ? undefined
              : Number(row.users_revision),
          // Re-delivers a revocation whose immediate push failed.
          ...(row?.content_epoch == null
            ? {}
            : { content_epoch: Number(row.content_epoch) }),
        });
        applied += 1;
      } catch (err) {
        logger.debug("failed applying project users delta", {
          project_id,
          err,
        });
      }
    }
    return applied;
  };

  const applyStopPolicyRows = async (
    rows: HostProjectStopPolicyRow[],
  ): Promise<number> => {
    let applied = 0;
    for (const row of rows) {
      const project_id = `${row?.project_id ?? ""}`.trim();
      if (!project_id) continue;
      try {
        upsertProjectStopPolicy({
          project_id,
          owner_account_id: `${row?.owner_account_id ?? ""}`.trim() || null,
          shared_compute_priority: Number(row?.shared_compute_priority ?? 0),
          authoritative_last_edited_ms:
            row?.authoritative_last_edited_ms != null
              ? Number(row.authoritative_last_edited_ms)
              : null,
          policy_updated_ms: Number(row?.policy_updated_ms ?? 0),
          stop_override: row?.stop_override ?? "default",
        });
        applied += 1;
      } catch (err) {
        logger.debug("failed applying stop policy delta", {
          project_id,
          err,
        });
      }
    }
    return applied;
  };

  const syncUserDeltas = async (reason: string): Promise<void> => {
    let cursor = getUserDeltaCursor();
    let totalApplied = 0;
    let batches = 0;
    while (batches < 5) {
      const request = {
        host_id: id,
        since_ms: cursor,
        limit: USER_DELTA_BATCH_LIMIT,
      };
      const started = Date.now();
      let resp;
      try {
        resp = await registry.listProjectUserDeltas(request);
        recordProjectHostRpcTraffic({
          channel: "registry",
          method: "listProjectUserDeltas",
          args: [request],
          result: resp,
          duration_ms: Date.now() - started,
          stats: {
            rows: resp?.rows?.length ?? 0,
            has_more: resp?.has_more ? 1 : 0,
          },
        });
      } catch (err) {
        recordProjectHostRpcTraffic({
          channel: "registry",
          method: "listProjectUserDeltas",
          args: [request],
          error: true,
          duration_ms: Date.now() - started,
        });
        throw err;
      }
      batches += 1;
      const rows = resp?.rows ?? [];
      totalApplied += await applyUserRows(rows);
      cursor = Math.max(cursor, Number(resp?.next_since_ms ?? cursor));
      if (!resp?.has_more || rows.length === 0) {
        break;
      }
    }
    setUserDeltaCursor(cursor);
    if (totalApplied > 0) {
      logger.debug("applied project user deltas", {
        reason,
        applied: totalApplied,
        cursor_ms: cursor,
      });
    }
  };

  const reconcileUsers = async (reason: string): Promise<void> => {
    const request = {
      host_id: id,
      limit: USER_RECONCILE_LIMIT,
      recent_days: USER_RECONCILE_RECENT_DAYS,
    };
    const started = Date.now();
    let resp;
    try {
      resp = await registry.listProjectUserReconcile(request);
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "listProjectUserReconcile",
        args: [request],
        result: resp,
        duration_ms: Date.now() - started,
        stats: {
          rows: resp?.rows?.length ?? 0,
          has_more: resp?.has_more ? 1 : 0,
        },
      });
    } catch (err) {
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "listProjectUserReconcile",
        args: [request],
        error: true,
        duration_ms: Date.now() - started,
      });
      throw err;
    }
    const rows = resp?.rows ?? [];
    const applied = await applyUserRows(rows);
    const cursorCandidate = rows.reduce(
      (m, row) => Math.max(m, Number(row?.updated_ms ?? 0)),
      0,
    );
    if (cursorCandidate > 0) {
      setUserDeltaCursor(Math.max(getUserDeltaCursor(), cursorCandidate));
    }
    logger.debug("project user reconcile completed", {
      reason,
      returned: rows.length,
      applied,
      truncated: !!resp?.has_more,
    });
  };

  const syncStopPolicyDeltas = async (reason: string): Promise<void> => {
    let cursor = getStopPolicyDeltaCursor();
    let totalApplied = 0;
    let batches = 0;
    while (batches < 5) {
      const request = {
        host_id: id,
        since_ms: cursor,
        limit: STOP_POLICY_DELTA_BATCH_LIMIT,
      };
      const started = Date.now();
      let resp;
      try {
        resp = await registry.listProjectStopPolicyDeltas(request);
        recordProjectHostRpcTraffic({
          channel: "registry",
          method: "listProjectStopPolicyDeltas",
          args: [request],
          result: resp,
          duration_ms: Date.now() - started,
          stats: {
            rows: resp?.rows?.length ?? 0,
            has_more: resp?.has_more ? 1 : 0,
          },
        });
      } catch (err) {
        recordProjectHostRpcTraffic({
          channel: "registry",
          method: "listProjectStopPolicyDeltas",
          args: [request],
          error: true,
          duration_ms: Date.now() - started,
        });
        throw err;
      }
      batches += 1;
      const rows = resp?.rows ?? [];
      totalApplied += await applyStopPolicyRows(rows);
      cursor = Math.max(cursor, Number(resp?.next_since_ms ?? cursor));
      if (!resp?.has_more || rows.length === 0) {
        break;
      }
    }
    setStopPolicyDeltaCursor(cursor);
    if (totalApplied > 0) {
      logger.debug("applied stop policy deltas", {
        reason,
        applied: totalApplied,
        cursor_ms: cursor,
      });
    }
  };

  const reconcileStopPolicy = async (reason: string): Promise<void> => {
    const request = {
      host_id: id,
      limit: STOP_POLICY_RECONCILE_LIMIT,
      recent_days: STOP_POLICY_RECONCILE_RECENT_DAYS,
    };
    const started = Date.now();
    let resp;
    try {
      resp = await registry.listProjectStopPolicyReconcile(request);
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "listProjectStopPolicyReconcile",
        args: [request],
        result: resp,
        duration_ms: Date.now() - started,
        stats: {
          rows: resp?.rows?.length ?? 0,
          has_more: resp?.has_more ? 1 : 0,
        },
      });
    } catch (err) {
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "listProjectStopPolicyReconcile",
        args: [request],
        error: true,
        duration_ms: Date.now() - started,
      });
      throw err;
    }
    const rows = resp?.rows ?? [];
    const applied = await applyStopPolicyRows(rows);
    const cursorCandidate = rows.reduce(
      (m, row) => Math.max(m, Number(row?.policy_updated_ms ?? 0)),
      0,
    );
    if (cursorCandidate > 0) {
      setStopPolicyDeltaCursor(
        Math.max(getStopPolicyDeltaCursor(), cursorCandidate),
      );
    }
    logger.debug("project stop policy reconcile completed", {
      reason,
      returned: rows.length,
      applied,
      truncated: !!resp?.has_more,
    });
    stopPolicyMirrorReady = true;
    maybeStartPressureController();
  };

  const recoverMasterConatTokenViaBootstrap = async (
    reason: string,
  ): Promise<boolean> => {
    const source = getProjectHostBootstrapConatSource({
      fallbackConatUrl: masterAddress,
    });
    if (!source) {
      logger.warn("missing master conat token and no bootstrap source", {
        reason,
        token_path: getProjectHostMasterConatTokenPath(),
      });
      return false;
    }
    try {
      const next = await fetchMasterConatTokenViaBootstrap(source);
      writeProjectHostMasterConatToken(next);
      currentMasterConatToken = next;
      logger.info("recovered master conat token via bootstrap endpoint", {
        reason,
        token_path: getProjectHostMasterConatTokenPath(),
      });
      return true;
    } catch (err) {
      logger.warn(
        "failed recovering master conat token via bootstrap endpoint",
        {
          reason,
          token_path: getProjectHostMasterConatTokenPath(),
          err,
        },
      );
      return false;
    }
  };

  const ensureMasterConatToken = async (reason: string): Promise<boolean> => {
    // If token is injected via env, external orchestration owns rotation.
    if (`${process.env.COCALC_PROJECT_HOST_MASTER_CONAT_TOKEN ?? ""}`.trim()) {
      return true;
    }
    const onDisk = getProjectHostMasterConatToken();
    const missingOnDisk = !onDisk;
    if (onDisk) {
      currentMasterConatToken = onDisk;
    }
    if (!currentMasterConatToken) {
      return await recoverMasterConatTokenViaBootstrap(reason);
    }

    let shouldRotate = missingOnDisk;
    try {
      const request = {
        host_id: id,
        current_token: currentMasterConatToken,
      };
      const started = Date.now();
      const status = await registry.getMasterConatTokenStatus(request);
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "getMasterConatTokenStatus",
        args: [request],
        result: status,
        duration_ms: Date.now() - started,
      });
      const expiresAt = new Date(status.expires_at).getTime();
      const msRemaining = expiresAt - Date.now();
      if (msRemaining <= MASTER_CONAT_ROTATE_WINDOW_MS) {
        shouldRotate = true;
      }
      logger.debug("master conat token status", {
        reason,
        expires_at: status.expires_at,
        ms_remaining: msRemaining,
        rotate_window_ms: MASTER_CONAT_ROTATE_WINDOW_MS,
        missing_on_disk: missingOnDisk,
      });
    } catch (err) {
      logger.warn("failed checking master conat token status", { reason, err });
      return await recoverMasterConatTokenViaBootstrap(
        `${reason}:status-check-failed`,
      );
    }

    if (!shouldRotate) {
      return true;
    }
    try {
      const request = {
        host_id: id,
        current_token: currentMasterConatToken,
      };
      const started = Date.now();
      const rotated = await registry.rotateMasterConatToken(request);
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "rotateMasterConatToken",
        args: [request],
        result: rotated,
        duration_ms: Date.now() - started,
      });
      const next = `${rotated?.master_conat_token ?? ""}`.trim();
      if (!next) {
        throw new Error("empty token returned by rotateMasterConatToken");
      }
      writeProjectHostMasterConatToken(next);
      currentMasterConatToken = next;
      logger.info("rotated master conat token", {
        reason,
        token_path: getProjectHostMasterConatTokenPath(),
        missing_on_disk: missingOnDisk,
      });
      return true;
    } catch (err) {
      logger.warn("failed rotating master conat token", {
        reason,
        token_path: getProjectHostMasterConatTokenPath(),
        err,
      });
      return false;
    }
  };

  const refreshProjectHostAuthPublicKey = async (reason: string) => {
    const started = Date.now();
    try {
      const resp = await registry.getProjectHostAuthPublicKey();
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "getProjectHostAuthPublicKey",
        args: [],
        result: resp,
        duration_ms: Date.now() - started,
      });
      if (resp?.project_host_auth_public_key) {
        setProjectHostAuthPublicKey(resp.project_host_auth_public_key);
        logger.debug("updated project-host auth public key", {
          reason,
        });
      }
    } catch (err) {
      recordProjectHostRpcTraffic({
        channel: "registry",
        method: "getProjectHostAuthPublicKey",
        args: [],
        error: true,
        duration_ms: Date.now() - started,
      });
      logger.warn("failed to refresh project-host auth public key", {
        reason,
        err,
      });
    }
  };

  // Subscribe early to avoid missing a publish that could happen during register().
  (async () => {
    try {
      const sub = await client.subscribe(`${SUBJECT}.keys`);
      for await (const msg of sub) {
        const data = msg.data as HostRegistration | undefined;
        if (data?.id) {
          if (data.sshpiperd_public_key) {
            setSshpiperdPublicKey(data.id, data.sshpiperd_public_key);
          }
          if (data.project_host_auth_public_key) {
            setProjectHostAuthPublicKey(data.project_host_auth_public_key);
          }
        }
      }
    } catch (err) {
      logger.warn("host key subscription failed", { err });
    }
  })();

  let ensureInFlight: Promise<boolean> | undefined;
  const runEnsureMasterConatToken = async (
    reason: string,
  ): Promise<boolean> => {
    if (ensureInFlight) {
      return await ensureInFlight;
    }
    ensureInFlight = ensureMasterConatToken(reason);
    try {
      return await ensureInFlight;
    } finally {
      ensureInFlight = undefined;
    }
  };

  await refreshProjectHostAuthPublicKey("startup");
  await runEnsureMasterConatToken("startup");
  await refreshCloudflaredDiagnostic({ force: true }).catch((err) => {
    logger.warn("initial cloudflared diagnostic refresh failed", { err });
  });
  await send("register");
  try {
    await syncUserDeltas("startup");
    await reconcileUsers("startup");
    await syncStopPolicyDeltas("startup");
    await reconcileStopPolicy("startup");
  } catch (err) {
    logger.warn("initial project metadata sync failed", { err });
  }
  try {
    const rootfsGc = await gcDeletedManagedRootfsCacheEntries();
    if (rootfsGc.removed > 0 || rootfsGc.failed > 0) {
      logger.info("initial managed RootFS cache GC completed", rootfsGc);
    }
  } catch (err) {
    logger.warn("initial managed RootFS cache GC failed", { err });
  }
  const stopRootfsScannerPreparation = startRootfsScannerBackgroundPreparation({
    intervalMs: ROOTFS_SCANNER_PREPARE_MS,
  });
  const timer = setInterval(() => void send("heartbeat"), 30_000);
  const deltaTimer = setInterval(() => {
    void syncUserDeltas("interval").catch((err) =>
      logger.debug("project user delta sync failed", { err }),
    );
  }, USER_DELTA_SYNC_MS);
  deltaTimer.unref?.();
  const stopPolicyDeltaTimer = setInterval(() => {
    void syncStopPolicyDeltas("interval").catch((err) =>
      logger.debug("project stop policy delta sync failed", { err }),
    );
  }, STOP_POLICY_DELTA_SYNC_MS);
  stopPolicyDeltaTimer.unref?.();
  const reconcileTimer = setInterval(() => {
    void reconcileUsers("interval").catch((err) =>
      logger.debug("project user reconcile failed", { err }),
    );
  }, USER_RECONCILE_MS);
  reconcileTimer.unref?.();
  const stopPolicyReconcileTimer = setInterval(() => {
    void reconcileStopPolicy("interval").catch((err) =>
      logger.debug("project stop policy reconcile failed", { err }),
    );
  }, STOP_POLICY_RECONCILE_MS);
  stopPolicyReconcileTimer.unref?.();
  const rootfsGcTimer = setInterval(() => {
    void gcDeletedManagedRootfsCacheEntries()
      .then((result) => {
        if (result.removed > 0 || result.failed > 0) {
          logger.info("managed RootFS cache GC completed", result);
        }
      })
      .catch((err) => logger.debug("managed RootFS cache GC failed", { err }));
  }, ROOTFS_CACHE_GC_MS);
  rootfsGcTimer.unref?.();
  let tokenRotationRetryStep = 0;
  let tokenRotationTimer: NodeJS.Timeout | undefined;
  const scheduleTokenRotation = (delayMs: number) => {
    if (tokenRotationTimer) {
      clearTimeout(tokenRotationTimer);
    }
    tokenRotationTimer = setTimeout(async () => {
      const ok = await runEnsureMasterConatToken("periodic");
      if (ok) {
        tokenRotationRetryStep = 0;
        scheduleTokenRotation(MASTER_CONAT_CHECK_MS);
      } else {
        const base =
          MASTER_CONAT_RETRY_STEPS_MS[
            Math.min(
              tokenRotationRetryStep,
              MASTER_CONAT_RETRY_STEPS_MS.length - 1,
            )
          ];
        tokenRotationRetryStep += 1;
        const jitter = Math.floor(base * 0.2 * Math.random());
        scheduleTokenRotation(base + jitter);
      }
    }, delayMs);
    tokenRotationTimer.unref?.();
  };
  scheduleTokenRotation(MASTER_CONAT_CHECK_MS);
  const missingTokenProbe = setInterval(() => {
    if (`${process.env.COCALC_PROJECT_HOST_MASTER_CONAT_TOKEN ?? ""}`.trim()) {
      return;
    }
    if (getProjectHostMasterConatToken()) {
      return;
    }
    void runEnsureMasterConatToken("missing-file-probe");
  }, MASTER_CONAT_MISSING_PROBE_MS);
  missingTokenProbe.unref?.();

  const stop = () => {
    clearInterval(timer);
    clearInterval(deltaTimer);
    clearInterval(stopPolicyDeltaTimer);
    clearInterval(reconcileTimer);
    clearInterval(stopPolicyReconcileTimer);
    pressureController?.stop();
    clearInterval(rootfsGcTimer);
    stopRootfsScannerPreparation();
    clearInterval(missingTokenProbe);
    if (tokenRotationTimer) {
      clearTimeout(tokenRotationTimer);
      tokenRotationTimer = undefined;
    }
    client.close?.();
    controlService?.close?.();
    localControlService?.close?.();
  };
  return {
    stop,
    heartbeat: async () => await send("heartbeat"),
    notifyShutdown,
  };
}
