import * as childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { podmanEnv } from "@cocalc/backend/podman/env";
import {
  appendSupervisionEvent,
  type HealthCheckDiagnostic,
  type SupervisionEvent,
} from "./supervision-events";
import { readProjectHostActivitySnapshot } from "./health-progress";
import { getProjectHostProcessTitle } from "./process-role";
import { trimTrailingSlashes } from "@cocalc/util/linear-text";
import { siteFundedCodexProxyPorts } from "./codex/site-funded-proxy-port";
import {
  assertBundleKeepsPersistVolumes,
  projectHostCurrentLink,
} from "./persist-layout-guard";
import {
  parseEnvFile,
  RUNTIME_UID_MODE_KEY,
  runtimeUidModeFromEnvFiles,
} from "@cocalc/project-runner/run/env-file";

type DaemonAction = "start" | "stop" | "ensure" | "restart-project-host";

type DaemonCommand = {
  action: DaemonAction;
  index: number;
};

type EnsureOptions = {
  quietHealthy?: boolean;
  preserveManagedAuxiliaryDaemons?: boolean;
  preserveAcpWorkers?: boolean;
};

type StopOptions = {
  preserveManagedAuxiliaryDaemons?: boolean;
  preserveAcpWorkers?: boolean;
};

export type ProjectHostRuntimeInspection = {
  dataDir: string;
  currentVersion?: string;
  runningPid?: number;
  runningVersion?: string;
  healthy: boolean;
};

const DEFAULT_ENV_FILE = "/etc/cocalc/project-host.env";
const DEFAULT_LOCAL_ENV_FILE = "/etc/cocalc/project-host.local.env";
const RELOAD_ENV_FILES = "COCALC_PROJECT_HOST_RELOAD_ENV_FILES";
const ENV_FILE_SELECTORS = new Set([
  "COCALC_PROJECT_HOST_DAEMON_ENV_FILE",
  "COCALC_PROJECT_HOST_DAEMON_LOCAL_ENV_FILE",
]);
const processRuntime = {
  spawn: childProcess.spawn,
  spawnSync: childProcess.spawnSync,
};
const PODMAN_STALE_STATE_PATTERNS = [
  "invalid internal status",
  'try resetting the pause process with "podman system migrate"',
  "could not find any running process",
];
const PODMAN_RUNTIME_NAMESPACE_ERROR_PATTERNS = [
  /cannot re-exec process to join the existing user namespace/i,
  /cannot join .*user namespace/i,
  /invalid internal status/i,
];
const DEFAULT_FORENSICS_ROOT = "/var/lib/cocalc-project-host-forensics";
const PROJECT_HOST_LOG_HISTORY_DIR = "log-history";
const PROJECT_HOST_LOG_HISTORY_PREFIX = "project-host-";
const CONAT_PERSIST_LOG_HISTORY_PREFIX = "conat-persist-";
const HOST_AGENT_LOG_HISTORY_PREFIX = "host-agent-";
// Archived "<log>.stdio" files; these prefixes must not start with a log
// prefix above, so each kind keeps its own retention count.
const PROJECT_HOST_STDIO_HISTORY_PREFIX = "stdio-project-host-";
const CONAT_PERSIST_STDIO_HISTORY_PREFIX = "stdio-conat-persist-";
const DEFAULT_PROJECT_HOST_ROOTCTL =
  "/usr/local/sbin/cocalc-project-host-rootctl";
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
const healthFailureStreaks = new Map<string, number>();
const DEFAULT_BTRFS_MOUNTPOINT = "/mnt/cocalc";
const DAEMON_CONTROL_LOCK_DIR = "project-host-daemon-control-js.lock";
const DAEMON_CONTROL_LOCK_POLL_MS = 50;

function timestampedConsole(
  method: "log" | "warn" | "error",
  args: unknown[],
): void {
  if (process.env.NODE_ENV === "test") {
    globalThis.console[method](...args);
    return;
  }
  if (args.length === 1 && typeof args[0] === "string") {
    globalThis.console[method](`${new Date().toISOString()} ${args[0]}`);
    return;
  }
  globalThis.console[method](new Date().toISOString(), ...args);
}

const console = {
  log: (...args: unknown[]) => timestampedConsole("log", args),
  warn: (...args: unknown[]) => timestampedConsole("warn", args),
  error: (...args: unknown[]) => timestampedConsole("error", args),
};

function packageRoot(): string {
  const direct = path.join(__dirname, "package.json");
  if (fs.existsSync(direct)) {
    return __dirname;
  }
  return path.join(__dirname, "..");
}

function parseIndex(arg: string | undefined): number {
  if (arg == null) {
    return 0;
  }
  const index = Number(arg);
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(
      `Invalid instance index "${arg}". Provide a non-negative integer (e.g., 0, 1, 2).`,
    );
  }
  return index;
}

function parseDaemonArgs(args: string[]): DaemonCommand | null {
  if (args.length === 0) {
    return null;
  }
  const [first, second, third] = args;
  if (first === "start" || first === "stop" || first === "ensure") {
    return { action: first, index: parseIndex(second) };
  }
  const daemonIndex = args.indexOf("daemon");
  if (daemonIndex >= 0) {
    const action = args[daemonIndex + 1];
    const indexArg = args[daemonIndex + 2];
    if (
      action === "start" ||
      action === "stop" ||
      action === "ensure" ||
      action === "restart-project-host"
    ) {
      return { action, index: parseIndex(indexArg) };
    }
    if (action != null) {
      return { action: "start", index: parseIndex(action) };
    }
    return { action: "start", index: 0 };
  }
  if (first === "daemon") {
    if (second == null) {
      return { action: "start", index: 0 };
    }
    if (
      second === "start" ||
      second === "stop" ||
      second === "ensure" ||
      second === "restart-project-host"
    ) {
      return { action: second, index: parseIndex(third) };
    }
    return { action: "start", index: parseIndex(second) };
  }
  if (first === "--daemon" || first === "--daemon-start") {
    return { action: "start", index: parseIndex(second) };
  }
  if (first === "--daemon-stop") {
    return { action: "stop", index: parseIndex(second) };
  }
  return null;
}

// The one env-file parser: project-runner's separate preflight reads the
// operator's project-exec mode with it too.
export { parseEnvFile };

function loadEnvFromFile(envFile: string): Record<string, string> {
  if (!fs.existsSync(envFile)) {
    return {};
  }
  try {
    const content = fs.readFileSync(envFile, "utf8");
    return parseEnvFile(content);
  } catch {
    return {};
  }
}

function inheritedEnvForFileReload(
  inheritedEnv: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inheritedEnv)) {
    if (key === RELOAD_ENV_FILES) {
      continue;
    }
    if (ENV_FILE_SELECTORS.has(key)) {
      env[key] = value;
      continue;
    }
    if (
      key.startsWith("COCALC_") ||
      key.startsWith("PROJECT_HOST_") ||
      key.startsWith("PROJECT_RUNNER_") ||
      [
        "DATA",
        "DEBUG",
        "DEBUG_CONSOLE",
        "HOST",
        "MASTER_CONAT_SERVER",
        "PORT",
        "TEMP",
        "TMP",
        "TMPDIR",
      ].includes(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function decodeProcMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(parseInt(octal, 8)),
  );
}

function mountedFilesystemType(
  mountpoint: string,
  mountsContent = fs.readFileSync("/proc/mounts", "utf8"),
): string | undefined {
  for (const line of mountsContent.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    if (parts.length < 3) continue;
    if (decodeProcMountPath(parts[1]) === mountpoint) {
      return parts[2];
    }
  }
  return undefined;
}

function defaultBtrfsMountpoint(): string | undefined {
  try {
    if (mountedFilesystemType(DEFAULT_BTRFS_MOUNTPOINT) === "btrfs") {
      return DEFAULT_BTRFS_MOUNTPOINT;
    }
  } catch {
    // Fall back to the sparse-image dev filesystem when /proc/mounts is not
    // readable or does not prove that /mnt/cocalc is actually btrfs.
  }
  return undefined;
}

function daemonEnvFilePath(): string {
  return (
    `${process.env.COCALC_PROJECT_HOST_DAEMON_ENV_FILE ?? ""}`.trim() ||
    DEFAULT_ENV_FILE
  );
}

function daemonLocalEnvFilePath(): string {
  return (
    `${process.env.COCALC_PROJECT_HOST_DAEMON_LOCAL_ENV_FILE ?? ""}`.trim() ||
    DEFAULT_LOCAL_ENV_FILE
  );
}

function normalizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      normalized[key] = value;
    }
  }
  return normalized;
}

function envIsTrue(value: string | undefined): boolean {
  return TRUE_VALUES.has(`${value ?? ""}`.trim().toLowerCase());
}

function envIsFalse(value: string | undefined): boolean {
  return FALSE_VALUES.has(`${value ?? ""}`.trim().toLowerCase());
}

function normalizeLoopbackHost(host: string): string {
  return host === "0.0.0.0" || host === "::" || host === "[::]"
    ? "127.0.0.1"
    : host;
}

function forensicsEnabled(): boolean {
  return envIsTrue(process.env.COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS);
}

function forensicsDurationSeconds(): number {
  const raw = Number(
    process.env.COCALC_PROJECT_HOST_DAEMON_CAPTURE_FORENSICS_SEC ?? 10,
  );
  if (!Number.isFinite(raw) || raw < 1) {
    return 10;
  }
  return Math.min(30, Math.floor(raw));
}

function rootctlPath(): string {
  return (
    `${process.env.COCALC_PROJECT_HOST_ROOTCTL ?? ""}`.trim() ||
    DEFAULT_PROJECT_HOST_ROOTCTL
  );
}

function healthFailureThreshold(): number {
  return getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_HEALTH_FAILS_BEFORE_RESTART",
    6,
  );
}

function activeProgressGraceMs(): number {
  return getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_ACTIVE_PROGRESS_GRACE_MS",
    60_000,
  );
}

function recentActivitySnapshotForPid(
  dataDir: string,
  pid: number,
): Record<string, unknown> | undefined {
  const snapshot = readProjectHostActivitySnapshot(dataDir);
  if (!snapshot) return;
  if (snapshot.pid !== pid) return;
  if (snapshot.active_operations <= 0) return;
  const ageMs = Math.max(0, Date.now() - snapshot.last_activity_ms);
  const graceMs = activeProgressGraceMs();
  if (ageMs > graceMs) return;
  return {
    active_operations: snapshot.active_operations,
    active_starts: snapshot.active_starts,
    active_stops: snapshot.active_stops,
    activity_pid: snapshot.pid,
    activity_last_ms_ago: ageMs,
    activity_grace_ms: graceMs,
  };
}

function healthFailureKey(
  dataDir: string,
  component: "project-host" | "conat-router" | "conat-persist",
): string {
  return `${dataDir}:${component}`;
}

function resetHealthFailureStreak(
  dataDir: string,
  component: "project-host" | "conat-router" | "conat-persist",
): void {
  healthFailureStreaks.delete(healthFailureKey(dataDir, component));
}

function noteHealthFailure(
  dataDir: string,
  component: "project-host" | "conat-router" | "conat-persist",
): { failures: number; allowedFailures: number; shouldRestart: boolean } {
  const key = healthFailureKey(dataDir, component);
  const failures = (healthFailureStreaks.get(key) ?? 0) + 1;
  healthFailureStreaks.set(key, failures);
  const allowedFailures = healthFailureThreshold();
  return {
    failures,
    allowedFailures,
    shouldRestart: failures >= allowedFailures,
  };
}

function forensicsRoot(): string {
  if (process.env.NODE_ENV === "test") {
    return (
      process.env.COCALC_PROJECT_HOST_DAEMON_FORENSICS_ROOT ??
      DEFAULT_FORENSICS_ROOT
    );
  }
  return DEFAULT_FORENSICS_ROOT;
}

function captureDirFromRootctlOutput(stdout: string): string | undefined {
  const match = stdout.match(/^CAPTURE_DIR=(.+)$/m);
  if (!match) return;
  const captureDir = path.resolve(match[1]);
  const root = path.resolve(forensicsRoot());
  if (path.dirname(captureDir) !== root) return;
  if (
    !/^(project-host|conat-router|conat-persist)-pid\d+-[A-Za-z0-9]+$/.test(
      path.basename(captureDir),
    )
  ) {
    return;
  }
  try {
    const info = fs.lstatSync(captureDir);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
  } catch {
    return;
  }
  return captureDir;
}

function writeForensicsFile(file: string, content: string): void {
  fs.writeFileSync(file, content);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort
  }
}

function captureProcessForensics({
  dataDir,
  component,
  pid,
  health,
  selectedVersion,
  runningVersion,
}: {
  dataDir: string;
  component: "project-host" | "conat-router" | "conat-persist";
  pid: number;
  health?: HealthCheckDiagnostic;
  selectedVersion?: string;
  runningVersion?: string;
}): void {
  if (!forensicsEnabled() || !Number.isInteger(pid) || pid <= 0) {
    return;
  }
  const startedAt = new Date().toISOString();
  const durationSeconds = forensicsDurationSeconds();
  const captureResult = spawnSyncText(
    "sudo",
    [
      "-n",
      rootctlPath(),
      "capture-forensics",
      component,
      String(pid),
      String(durationSeconds),
    ],
    { timeout: (durationSeconds + 10) * 1000 },
  );
  const captureDir = captureDirFromRootctlOutput(captureResult.stdout ?? "");
  if (captureDir) {
    writeForensicsFile(
      path.join(captureDir, "context.json"),
      `${JSON.stringify(
        {
          started_at: startedAt,
          component,
          pid,
          selected_version: selectedVersion,
          running_version: runningVersion,
          health,
        },
        null,
        2,
      )}\n`,
    );
  }
  if (
    !captureDir ||
    captureResult.error ||
    (captureResult.status != null &&
      captureResult.status !== 0 &&
      captureResult.status !== 124)
  ) {
    if (captureDir) {
      writeForensicsFile(
        path.join(captureDir, "capture-run.txt"),
        `${combinedSpawnOutput(captureResult)}\n`,
      );
    }
    recordDaemonEvent(dataDir, {
      component,
      action: "forensics_failed",
      message: "failed to capture unhealthy process forensics",
      pid,
      selected_version: selectedVersion,
      running_version: runningVersion,
      health,
      metadata: {
        capture_dir: captureDir,
        status: captureResult.status,
        error: captureResult.error
          ? `${captureResult.error}`
          : combinedSpawnOutput(captureResult) || undefined,
      },
    });
    return;
  }
  recordDaemonEvent(dataDir, {
    component,
    action: "forensics_captured",
    message: "captured unhealthy process forensics",
    pid,
    selected_version: selectedVersion,
    running_version: runningVersion,
    health,
    metadata: {
      capture_dir: captureDir,
      strace_status: captureResult.status,
      duration_seconds: durationSeconds,
    },
  });
}

function isProjectHostExternalConatRouterEnabled(
  env: Record<string, string>,
): boolean {
  void env;
  return true;
}

function isProjectHostExternalConatPersistEnabled(
  env: Record<string, string>,
): boolean {
  return envIsTrue(env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST);
}

function usesManagedLocalConatRouter(env: Record<string, string>): boolean {
  void env;
  return true;
}

function publicIngressEnabledValue(env: Record<string, string>): boolean {
  const value =
    `${env.COCALC_PROJECT_HOST_CONAT_ROUTER_PUBLIC_INGRESS ?? ""}`.trim();
  if (!value) {
    return true;
  }
  return !envIsFalse(value);
}

function usesManagedLocalConatPersist(env: Record<string, string>): boolean {
  if (!isProjectHostExternalConatPersistEnabled(env)) {
    return false;
  }
  return !envIsFalse(env.COCALC_PROJECT_HOST_MANAGE_CONAT_PERSIST);
}

function ensureDefaults(env: Record<string, string>, index: number): void {
  const managedRouter = usesManagedLocalConatRouter(env);
  const managedPublicIngress = managedRouter && publicIngressEnabledValue(env);
  env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_ROUTER = "1";
  if (!`${env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST ?? ""}`.trim()) {
    env.COCALC_PROJECT_HOST_EXTERNAL_CONAT_PERSIST = "1";
  }
  if (!env.COCALC_DISABLE_BEES) {
    env.COCALC_DISABLE_BEES = "no";
  }
  if (!env.MASTER_CONAT_SERVER) {
    env.MASTER_CONAT_SERVER = "http://localhost:9001";
  }
  if (!env.PROJECT_HOST_NAME) {
    env.PROJECT_HOST_NAME = `host-${index}`;
  }
  if (!env.PROJECT_HOST_REGION) {
    env.PROJECT_HOST_REGION = "west";
  }
  if (!env.PROJECT_HOST_PUBLIC_URL) {
    env.PROJECT_HOST_PUBLIC_URL = `http://localhost:${9002 + index}`;
  }
  if (!env.PROJECT_HOST_INTERNAL_URL) {
    env.PROJECT_HOST_INTERNAL_URL = `http://localhost:${9002 + index}`;
  }
  if (!env.PROJECT_HOST_SSH_SERVER) {
    env.PROJECT_HOST_SSH_SERVER = `localhost:${2222 + index}`;
  }
  if (!env.COCALC_FILE_SERVER_MOUNTPOINT) {
    const mountpoint = defaultBtrfsMountpoint();
    if (mountpoint) {
      env.COCALC_FILE_SERVER_MOUNTPOINT = mountpoint;
    }
  }
  if (
    env.COCALC_FILE_SERVER_MOUNTPOINT &&
    !env.COCALC_PROJECT_RUNNER_MOUNTPOINT
  ) {
    env.COCALC_PROJECT_RUNNER_MOUNTPOINT = env.COCALC_FILE_SERVER_MOUNTPOINT;
  }
  if (!env.PROJECT_RUNNER_NAME) {
    env.PROJECT_RUNNER_NAME = String(index);
  }
  if (!env.HOST) {
    env.HOST = "127.0.0.1";
  }
  if (!env.PORT) {
    env.PORT = String(9002 + index);
  }
  const basePort = parsePort(env.PORT) ?? 9002 + index;
  if (!env.COCALC_SSH_SERVER) {
    env.COCALC_SSH_SERVER = `localhost:${2222 + index}`;
  }
  env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST =
    env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST ?? "127.0.0.1";
  env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT =
    env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT ?? String(basePort + 100);
  env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL = `http://${env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST}:${env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT}`;
  // Derived here from the env files' PORT, as the host egress block derives
  // it: the project-host child runs with PORT rewritten to the app port.
  env.COCALC_PROJECT_HOST_SITE_CODEX_PROXY_PORT = String(
    siteFundedCodexProxyPorts(env)[0],
  );
  if (!`${env.COCALC_PROJECT_HOST_CONAT_ROUTER_PUBLIC_INGRESS ?? ""}`.trim()) {
    env.COCALC_PROJECT_HOST_CONAT_ROUTER_PUBLIC_INGRESS = "1";
  }
  if (managedPublicIngress) {
    env.COCALC_PROJECT_HOST_APP_HOST =
      env.COCALC_PROJECT_HOST_APP_HOST ?? "127.0.0.1";
    env.COCALC_PROJECT_HOST_APP_PORT =
      env.COCALC_PROJECT_HOST_APP_PORT ?? String(basePort + 1);
    env.COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_HOST =
      env.COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_HOST ??
      env.HOST ??
      "127.0.0.1";
    env.COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT =
      env.COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT ?? String(basePort);
  }
  if (usesManagedLocalConatPersist(env)) {
    env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST =
      env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST ?? "127.0.0.1";
    env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT =
      env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT ??
      String(basePort + 200);
  }
}

function isSupportedManagedLocalRouterUrl(
  env: Record<string, string>,
  explicitRouterUrl: string,
  index: number,
): boolean {
  const trimmed = explicitRouterUrl.trim();
  if (!trimmed) {
    return false;
  }
  const basePort = parsePort(env.PORT) ?? 9002 + index;
  const expectedHost = normalizeLoopbackHost(
    `${env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST ?? "127.0.0.1"}`.trim() ||
      "127.0.0.1",
  );
  const expectedPort =
    parsePort(env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT) ?? basePort + 100;
  try {
    const parsed = new URL(trimmed);
    const actualHost = normalizeLoopbackHost(parsed.hostname);
    const actualPort =
      parsePort(parsed.port) ??
      (parsed.protocol === "http:"
        ? 80
        : parsed.protocol === "https:"
          ? 443
          : undefined);
    return (
      parsed.protocol === "http:" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      actualHost === expectedHost &&
      actualPort === expectedPort
    );
  } catch {
    return false;
  }
}

// The daemon's environment from its env files and the inherited env, with
// COCALC_DATA and DATA set (throws if neither is known): what every process
// of the daemon starts from.  Also used by the persist-records-recover
// command (028 ALT-D2), which acts for the persist on these paths.
/** An env file's text: null if it doesn't exist, undefined if it can't be
 * read. */
function readEnvFileText(envFile: string): string | null | undefined {
  try {
    return fs.readFileSync(envFile, "utf8");
  } catch (err) {
    return (err as { code?: string })?.code === "ENOENT" ? null : undefined;
  }
}

// The runtime uid mode's env files: ALWAYS the two fixed paths the
// operator's project-exec helper reads, whatever the env-file selectors
// (COCALC_PROJECT_HOST_DAEMON_ENV_FILE, ..._LOCAL_ENV_FILE) say for the other
// settings. Tests replace the reader, never the paths.
const RUNTIME_UID_MODE_FILES = [DEFAULT_ENV_FILE, DEFAULT_LOCAL_ENV_FILE];
let readModeFile: (path: string) => string | null | undefined = readEnvFileText;

export function baseDaemonEnv(): Record<string, string> {
  const fileEnv = loadEnvFromFile(daemonEnvFilePath());
  const localFileEnv = loadEnvFromFile(daemonLocalEnvFilePath());
  const inheritedEnv = normalizeEnv(process.env);
  const env = envIsTrue(inheritedEnv[RELOAD_ENV_FILES])
    ? {
        ...inheritedEnvForFileReload(inheritedEnv),
        ...fileEnv,
        ...localFileEnv,
      }
    : { ...fileEnv, ...localFileEnv, ...inheritedEnv };
  delete env[RELOAD_ENV_FILES];
  // The runtime uid mode comes ONLY from the env files (local wins), by the
  // closed rules the operator's project-exec helper also applies: never from
  // the inherited environment, which the helper can't see.
  delete env[RUNTIME_UID_MODE_KEY];
  const mode = runtimeUidModeFromEnvFiles(
    RUNTIME_UID_MODE_FILES.map((path) => readModeFile(path)),
  );
  if (mode !== undefined) env[RUNTIME_UID_MODE_KEY] = mode;
  const dataDir = env.COCALC_DATA ?? env.DATA;
  if (!dataDir) {
    throw new Error(
      "COCALC_DATA (or DATA) must be set, or provide a project-host env file",
    );
  }
  env.COCALC_DATA = env.COCALC_DATA ?? dataDir;
  env.DATA = env.DATA ?? dataDir;
  return env;
}

function resolveEnv(index: number): {
  env: Record<string, string>;
  dataDir: string;
  agentLogPath: string;
  agentPidPath: string;
  logPath: string;
  pidPath: string;
  persistEnabled: boolean;
  managedPersist: boolean;
  persistHealthHost: string;
  persistHealthPort?: number;
  persistLogPath: string;
  persistPidPath: string;
  routerEnabled: boolean;
  managedRouter: boolean;
  managedPublicIngress: boolean;
  routerHost: string;
  routerPort?: number;
  routerUrl?: string;
  routerIngressHost: string;
  routerIngressPort?: number;
  routerLogPath: string;
  routerPidPath: string;
  httpPort?: number;
  projectHostHost: string;
  projectHostPort?: number;
  sshPort?: number;
} {
  const env = baseDaemonEnv();
  const dataDir = env.COCALC_DATA;
  if (!env.COCALC_BIN_PATH && env.COCALC_PROJECT_TOOLS) {
    env.COCALC_BIN_PATH = env.COCALC_PROJECT_TOOLS;
  }
  if (env.COCALC_RUSTIC && !env.COCALC_RUSTIC_REPO) {
    env.COCALC_RUSTIC_REPO = path.join(env.COCALC_RUSTIC, "rustic");
  }
  const explicitRouterUrl =
    `${env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL ?? ""}`.trim().length
      ? env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL
      : "";
  ensureDefaults(env, index);
  const routerEnabled = isProjectHostExternalConatRouterEnabled(env);
  const managedRouter = usesManagedLocalConatRouter(env);
  if (
    `${explicitRouterUrl}`.trim() &&
    !isSupportedManagedLocalRouterUrl(env, explicitRouterUrl, index)
  ) {
    throw new Error(
      "project-host no longer supports an external conat router; remove COCALC_PROJECT_HOST_CONAT_ROUTER_URL or point it at the managed local router daemon",
    );
  }
  const managedPublicIngress = publicIngressEnabledValue(env);
  const persistEnabled = isProjectHostExternalConatPersistEnabled(env);
  const managedPersist = usesManagedLocalConatPersist(env);
  const logPath = path.join(dataDir, "log");
  const pidPath = path.join(dataDir, "daemon.pid");
  const agentLogPath = path.join(dataDir, "host-agent.log");
  const agentPidPath = path.join(dataDir, "host-agent.pid");
  const persistLogPath = path.join(dataDir, "conat-persist.log");
  const persistPidPath = path.join(dataDir, "conat-persist.pid");
  const routerLogPath = path.join(dataDir, "conat-router.log");
  const routerPidPath = path.join(dataDir, "conat-router.pid");
  if (!env.DEBUG_FILE) {
    env.DEBUG_FILE = logPath;
  }
  // No size rotation on project hosts until the log retention design lands
  // (production logs must be kept for 30 days; log + log.1 alone would keep
  // less on a busy host). The logs are archived on each start as before;
  // writers still follow a rotation, and stdio has its own file. Set
  // COCALC_DEBUG_FILE_MAX_BYTES in the host env file to turn rotation on.
  if (env.COCALC_DEBUG_FILE_MAX_BYTES == null) {
    env.COCALC_DEBUG_FILE_MAX_BYTES = "0";
  }
  if (!env.DEBUG_CONSOLE) {
    env.DEBUG_CONSOLE = "no";
  }
  return {
    env,
    dataDir,
    agentLogPath,
    agentPidPath,
    logPath,
    pidPath,
    persistEnabled,
    managedPersist,
    persistHealthHost:
      env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST ?? "127.0.0.1",
    persistHealthPort: parsePort(
      env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT,
    ),
    persistLogPath,
    persistPidPath,
    routerEnabled,
    managedRouter,
    managedPublicIngress,
    routerHost: env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST ?? "127.0.0.1",
    routerPort: parsePort(env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT),
    routerUrl:
      `${env.COCALC_PROJECT_HOST_CONAT_ROUTER_URL ?? ""}`.trim() || undefined,
    routerIngressHost:
      env.COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_HOST ??
      env.HOST ??
      "127.0.0.1",
    routerIngressPort: parsePort(
      env.COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT,
    ),
    routerLogPath,
    routerPidPath,
    httpPort:
      parsePort(env.COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT) ??
      parsePort(env.PORT),
    projectHostHost:
      env.COCALC_PROJECT_HOST_APP_HOST ?? env.HOST ?? "127.0.0.1",
    projectHostPort:
      parsePort(env.COCALC_PROJECT_HOST_APP_PORT) ?? parsePort(env.PORT),
    sshPort: parsePort(env.PROJECT_HOST_SSH_SERVER ?? env.COCALC_SSH_SERVER),
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      const status = readProcFile(`/proc/${pid}/status`)?.toString("utf8");
      const state = status?.match(/^State:\s+([A-Z])/m)?.[1];
      if (state === "Z") {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const idx = trimmed.lastIndexOf(":");
  const raw = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

function readProcFile(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file);
  } catch {
    return undefined;
  }
}

function readProcCmdline(pid: number): string[] {
  const data = readProcFile(`/proc/${pid}/cmdline`);
  if (!data?.length) return [];
  return data
    .toString("utf8")
    .split("\u0000")
    .map((x) => x.trim())
    .filter(Boolean);
}

function readProcCwd(pid: number): string | undefined {
  try {
    return fs.realpathSync(`/proc/${pid}/cwd`);
  } catch {
    return undefined;
  }
}

function readProcEnv(pid: number): Record<string, string> {
  const data = readProcFile(`/proc/${pid}/environ`);
  const env: Record<string, string> = {};
  if (!data?.length) return env;
  for (const entry of data.toString("utf8").split("\u0000")) {
    const idx = entry.indexOf("=");
    if (idx <= 0) continue;
    env[entry.slice(0, idx)] = entry.slice(idx + 1);
  }
  return env;
}

function listProcPids(): number[] {
  if (process.platform !== "linux") return [];
  try {
    return fs
      .readdirSync("/proc", { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => Number(entry.name))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function isManagedProjectHostTitle(cmdline: string[]): boolean {
  const title = cmdline[0];
  if (!title) return false;
  return /^(project-host:(app|host-agent(?::\d+)?|conat-router|conat-persist))$/.test(
    title,
  );
}

function isHostAgentTitle(cmdline: string[]): boolean {
  const title = cmdline[0];
  if (!title) return false;
  return /^project-host:host-agent(?::\d+)?$/.test(title);
}

function isAcpWorkerTitle(cmdline: string[]): boolean {
  return cmdline[0] === "project-host:acp-worker";
}

function matchesProjectHostCmdline(cmdline: string[]): boolean {
  return (
    cmdline.some(
      (arg) =>
        arg.includes("/project-host/bundles/") &&
        (arg.endsWith("/main/index.js") || arg.endsWith("/dist/main.js")),
    ) || isManagedProjectHostTitle(cmdline)
  );
}

function matchesHostAgentCmdline(cmdline: string[]): boolean {
  return (
    isHostAgentTitle(cmdline) ||
    matchesProjectHostCmdline(cmdline) ||
    cmdline.some((arg) => arg.endsWith("/dist/host-agent.js"))
  );
}

function isRouterDaemonEnv(env: Record<string, string>): boolean {
  return env.COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON === "1";
}

function isPersistDaemonEnv(env: Record<string, string>): boolean {
  return env.COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON === "1";
}

function isHostAgentEnv(env: Record<string, string>): boolean {
  return env.COCALC_PROJECT_HOST_AGENT === "1";
}

function isAcpWorkerEnv(env: Record<string, string>): boolean {
  return env.COCALC_PROJECT_HOST_ACP_WORKER === "1";
}

function matchesSshpiperdCmdline(cmdline: string[], port: number): boolean {
  return (
    cmdline.some((arg) => /(?:^|\/)sshpiperd$/.test(arg)) &&
    cmdline.includes(`--port=${port}`)
  );
}

function matchingProjectHostPids(dataDir: string, httpPort?: number): number[] {
  const matches: number[] = [];
  for (const pid of listProcPids()) {
    if (pid === process.pid) continue;
    const cmdline = readProcCmdline(pid);
    if (!matchesProjectHostCmdline(cmdline)) continue;
    const env = readProcEnv(pid);
    if (
      isRouterDaemonEnv(env) ||
      isPersistDaemonEnv(env) ||
      isHostAgentEnv(env) ||
      isAcpWorkerEnv(env)
    ) {
      continue;
    }
    const procData = env.COCALC_DATA ?? env.DATA;
    const procPort = Number(env.PORT);
    if (
      procData === dataDir ||
      (httpPort != null && procPort === httpPort) ||
      (!procData && !Number.isFinite(procPort))
    ) {
      matches.push(pid);
    }
  }
  return matches;
}

function matchingHostAgentPids(dataDir: string): number[] {
  const matches: number[] = [];
  for (const pid of listProcPids()) {
    if (pid === process.pid) continue;
    const cmdline = readProcCmdline(pid);
    if (!matchesHostAgentCmdline(cmdline)) continue;
    const env = readProcEnv(pid);
    if (!isHostAgentEnv(env)) continue;
    const procData = env.COCALC_DATA ?? env.DATA;
    if (procData === dataDir || !procData) {
      matches.push(pid);
    }
  }
  return matches;
}

function matchingConatRouterPids(
  dataDir: string,
  routerPort?: number,
): number[] {
  const matches: number[] = [];
  for (const pid of listProcPids()) {
    if (pid === process.pid) continue;
    const cmdline = readProcCmdline(pid);
    if (!matchesProjectHostCmdline(cmdline)) continue;
    const env = readProcEnv(pid);
    if (!isRouterDaemonEnv(env)) continue;
    const procData = env.COCALC_DATA ?? env.DATA;
    const procPort = parsePort(
      env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT ?? env.PORT,
    );
    if (
      procData === dataDir ||
      (routerPort != null && procPort === routerPort) ||
      (!procData && routerPort == null)
    ) {
      matches.push(pid);
    }
  }
  return matches;
}

function matchingConatPersistPids(
  dataDir: string,
  persistHealthPort?: number,
): number[] {
  const matches: number[] = [];
  for (const pid of listProcPids()) {
    if (pid === process.pid) continue;
    const cmdline = readProcCmdline(pid);
    if (!matchesProjectHostCmdline(cmdline)) continue;
    const env = readProcEnv(pid);
    if (!isPersistDaemonEnv(env)) continue;
    const procData = env.COCALC_DATA ?? env.DATA;
    const procPort = parsePort(
      env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT ?? env.PORT,
    );
    if (
      procData === dataDir ||
      (persistHealthPort != null && procPort === persistHealthPort) ||
      (!procData && persistHealthPort == null)
    ) {
      matches.push(pid);
    }
  }
  return matches;
}

function matchingAcpWorkerPids(dataDir: string): number[] {
  const matches: number[] = [];
  for (const pid of listProcPids()) {
    if (pid === process.pid) continue;
    const cmdline = readProcCmdline(pid);
    if (!isAcpWorkerTitle(cmdline) && !matchesProjectHostCmdline(cmdline)) {
      continue;
    }
    const env = readProcEnv(pid);
    if (!isAcpWorkerEnv(env)) continue;
    const procData = env.COCALC_DATA ?? env.DATA;
    if (procData === dataDir || !procData) {
      matches.push(pid);
    }
  }
  return matches;
}

function matchingSshpiperdPids(sshPort?: number): number[] {
  if (sshPort == null) return [];
  const matches: number[] = [];
  for (const pid of listProcPids()) {
    if (pid === process.pid) continue;
    if (matchesSshpiperdCmdline(readProcCmdline(pid), sshPort)) {
      matches.push(pid);
    }
  }
  return matches;
}

function getPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function archivePreviousComponentLog(
  dataDir: string,
  logPath: string,
  prefix = PROJECT_HOST_LOG_HISTORY_PREFIX,
): string | undefined {
  if (!fs.existsSync(logPath)) {
    return;
  }
  const historyDir = path.join(dataDir, PROJECT_HOST_LOG_HISTORY_DIR);
  fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `${prefix}${timestamp}`;
  let archivePath = path.join(historyDir, `${base}.log`);
  for (let suffix = 1; fs.existsSync(archivePath); suffix += 1) {
    archivePath = path.join(historyDir, `${base}-${suffix}.log`);
  }
  fs.renameSync(logPath, archivePath);
  try {
    fs.chmodSync(archivePath, 0o600);
  } catch {
    // best effort
  }

  const keep = Math.min(
    50,
    getPositiveIntEnv("COCALC_PROJECT_HOST_LOG_HISTORY_LIMIT", 5),
  );
  const archived = fs
    .readdirSync(historyDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".log"))
    .sort()
    .reverse();
  for (const name of archived.slice(keep)) {
    fs.rmSync(path.join(historyDir, name), { force: true });
  }
  return archivePath;
}

// A component's stdout/stderr go to "<log>.stdio", never to its DEBUG_FILE:
// the debug logger rotates that file by renaming it (backend/logger.ts) and
// an inherited fd cannot follow a rename, so crash traces would end up in a
// renamed or deleted file. The stdio file holds what a process prints
// outside the logger (crash traces, warnings). It is not rotated; on start
// it is archived like the log (archivePrefix), or removed when the component
// truncates its log on start (the router).
//
// The DEBUG_FILE itself is still created here with mode 0600, so its first
// writer does not pick the mode.
function openComponentStdio(opts: {
  dataDir: string;
  logPath: string;
  archivePrefix?: string;
}): { stdout: number; stderr: number; stdioPath: string } {
  const stdioPath = `${opts.logPath}.stdio`;
  if (opts.archivePrefix) {
    try {
      archivePreviousComponentLog(opts.dataDir, stdioPath, opts.archivePrefix);
    } catch (err) {
      console.error(
        `warning: unable to archive existing log at ${stdioPath}; preserving it by appending:`,
        err,
      );
    }
  } else {
    try {
      fs.rmSync(stdioPath, { force: true });
    } catch (err) {
      console.error(`warning: unable to truncate log at ${stdioPath}:`, err);
    }
  }
  fs.closeSync(fs.openSync(opts.logPath, "a", 0o600));
  const stdout = fs.openSync(stdioPath, "a", 0o600);
  const stderr = fs.openSync(stdioPath, "a", 0o600);
  for (const file of [opts.logPath, stdioPath]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best effort
    }
  }
  return { stdout, stderr, stdioPath };
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withDaemonControlLock<T>(index: number, fn: () => T): T {
  const { dataDir } = resolveEnv(index);
  const lockDir = path.join(dataDir, "tmp", DAEMON_CONTROL_LOCK_DIR);
  const ownerPath = path.join(lockDir, "owner.json");
  const waitMs =
    getPositiveIntEnv("COCALC_PROJECT_HOST_CONTROL_LOCK_WAIT_SECONDS", 30) *
    1_000;
  const deadline = Date.now() + waitMs;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });

  while (true) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(
        ownerPath,
        JSON.stringify({
          pid: process.pid,
          acquired_at: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      let ownerPid: number | undefined;
      try {
        ownerPid = Number(JSON.parse(fs.readFileSync(ownerPath, "utf8")).pid);
      } catch {
        // The owner may still be writing its metadata.
      }
      const staleOwner =
        ownerPid != null && Number.isInteger(ownerPid) && !isRunning(ownerPid);
      const staleUnownedLock =
        ownerPid == null && (pidFileAgeMs(lockDir) ?? 0) > waitMs;
      if (staleOwner || staleUnownedLock) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `timed out waiting for project-host daemon control lock${ownerPid ? ` held by pid ${ownerPid}` : ""}`,
        );
      }
      sleepMs(DAEMON_CONTROL_LOCK_POLL_MS);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function pidFileAgeMs(pidPath: string): number | undefined {
  try {
    const stats = fs.statSync(pidPath);
    if (!Number.isFinite(stats.mtimeMs)) {
      return;
    }
    return Math.max(0, Date.now() - stats.mtimeMs);
  } catch {
    return;
  }
}

function waitForExit(pid: number, timeoutMs: number, pollMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isRunning(pid)) {
      return true;
    }
    sleepMs(pollMs);
  }
  return !isRunning(pid);
}

function waitForHealthCheckSync(
  check: () => boolean,
  opts: {
    timeoutMs: number;
    pollMs: number;
    pid?: number;
    label: string;
  },
): void {
  const { timeoutMs, pollMs, pid, label } = opts;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    // Every managed start runs under the daemon control lock, so nothing else
    // can have replaced this process: if it exited, fail now and release the
    // lock, and the host agent retries (with backoff) instead of this caller
    // holding the component down until the timeout.
    if (pid != null && !isRunning(pid)) {
      throw new Error(`${label} exited before becoming healthy`);
    }
    sleepMs(pollMs);
  }
  throw new Error(`${label} did not become healthy within ${timeoutMs}ms`);
}

function healthCheckUrl(
  env: Record<string, string>,
  httpPort?: number,
): string {
  const explicit = `${env.COCALC_PROJECT_HOST_DAEMON_HEALTH_URL ?? ""}`.trim();
  if (explicit) {
    return explicit.endsWith("/healthz")
      ? explicit
      : `${trimTrailingSlashes(explicit)}/healthz`;
  }
  // The daemon watchdog runs on the host itself, so it must not depend on the
  // externally routed project-host URL. Fresh hosts can legitimately serve
  // /healthz on localhost before Cloudflare/DNS/public routing settles.
  const host = `${env.HOST ?? ""}`.trim() || "127.0.0.1";
  const localHost =
    host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const port = httpPort ?? parsePort(env.PORT) ?? 9002;
  return `http://${localHost}:${port}/healthz`;
}

function projectHostCurrentLinkPath(env: Record<string, string>): string {
  return projectHostCurrentLink(env);
}

function selectedVersionFromLink(linkPath: string): string | undefined {
  try {
    const resolved = fs.realpathSync(linkPath);
    const base = path.basename(resolved);
    if (base && base !== "current") {
      return base;
    }
  } catch {
    // ignore missing paths
  }
  return undefined;
}

function selectedProjectHostVersion(
  env: Record<string, string>,
): string | undefined {
  return selectedVersionFromLink(projectHostCurrentLinkPath(env));
}

function recordDaemonEvent(
  dataDir: string,
  event: Omit<SupervisionEvent, "source">,
): void {
  try {
    appendSupervisionEvent(dataDir, {
      source: "daemon",
      ...event,
    });
  } catch {
    // best effort
  }
}

function observeProjectHostSpawn(
  dataDir: string,
  child: childProcess.ChildProcess,
  selectedVersion?: string,
): void {
  if (typeof child.once !== "function") {
    return;
  }
  child.once("error", (err) => {
    recordDaemonEvent(dataDir, {
      component: "project-host",
      action: "spawn_failed",
      message: `project-host child process error: ${err.message}`,
      pid: child.pid,
      selected_version: selectedVersion,
      metadata: {
        error_name: err.name,
        error_message: err.message,
      },
    });
  });
}

function projectHostRuntimeRoot(env: Record<string, string>): string {
  try {
    return fs.realpathSync(projectHostCurrentLinkPath(env));
  } catch {
    return packageRoot();
  }
}

function projectHostRuntimeRootForVersion(
  env: Record<string, string>,
  desiredVersion?: string,
): string {
  const version = `${desiredVersion ?? ""}`.trim();
  if (!version) {
    return projectHostRuntimeRoot(env);
  }
  if (
    path.basename(version) !== version ||
    version === "." ||
    version === ".."
  ) {
    throw new Error(`invalid project-host runtime version: ${version}`);
  }
  let currentRoot: string;
  try {
    currentRoot = fs.realpathSync(projectHostCurrentLinkPath(env));
  } catch {
    throw new Error(
      `cannot resolve current project-host runtime while selecting ${version}`,
    );
  }
  const versionRoot = path.join(path.dirname(currentRoot), version);
  try {
    const resolved = fs.realpathSync(versionRoot);
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error("not a directory");
    }
    return resolved;
  } catch {
    throw new Error(
      `project-host runtime version is not installed: ${version}`,
    );
  }
}

function inferProjectHostBundleVersionFromCmdline(
  cmdline: string[],
): string | undefined {
  return inferProjectHostBundleVersionFromPathEntries(cmdline);
}

function inferProjectHostBundleVersionFromPathEntries(
  entries: string[],
): string | undefined {
  for (const entry of entries) {
    const match = entry.match(
      /\/project-host\/(?:bundles|versions)\/([^/]+)(?:\/|$)/,
    );
    if (match?.[1]) {
      return match[1];
    }
  }
  return;
}

function inferProjectHostBundleVersionFromPid(pid: number): string | undefined {
  const cmdline = readProcCmdline(pid);
  const fromCmdline = inferProjectHostBundleVersionFromPathEntries(cmdline);
  if (fromCmdline) return fromCmdline;

  const cwd = readProcCwd(pid);
  if (cwd) {
    const fromCwd = inferProjectHostBundleVersionFromPathEntries([cwd]);
    if (fromCwd) return fromCwd;
  }

  const env = readProcEnv(pid);
  const fromEnv = inferProjectHostBundleVersionFromPathEntries([
    `${env.COCALC_PROJECT_HOST_BUNDLE_PATH ?? ""}`.trim(),
    `${env.COCALC_PROJECT_HOST_CURRENT ?? ""}`.trim(),
  ]);
  if (fromEnv) return fromEnv;
  return;
}

function conatPersistHealthCheckUrl(
  env: Record<string, string>,
  persistHealthPort?: number,
): string {
  const host =
    `${env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_HOST ?? ""}`.trim() ||
    "127.0.0.1";
  const port =
    persistHealthPort ??
    parsePort(env.COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT) ??
    9202;
  return `http://${host}:${port}/healthz`;
}

function conatRouterHealthCheckUrl(
  env: Record<string, string>,
  routerPort?: number,
): string {
  const host =
    `${env.COCALC_PROJECT_HOST_CONAT_ROUTER_HOST ?? ""}`.trim() || "127.0.0.1";
  const port =
    routerPort ??
    parsePort(env.COCALC_PROJECT_HOST_CONAT_ROUTER_PORT) ??
    parsePort(env.PORT) ??
    9102;
  return `http://${host}:${port}/healthz`;
}

function inspectHealthUrlSync(url: string): HealthCheckDiagnostic {
  const timeoutSecondsValue = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_HEALTH_TIMEOUT_SEC",
    15,
  );
  const timeoutSeconds = String(timeoutSecondsValue);
  const probeTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_HEALTH_PROBE_TIMEOUT_MS",
    timeoutSecondsValue * 1000 + 3000,
  );
  const script = [
    "import json, sys, urllib.request, urllib.error",
    "url = sys.argv[1]",
    "timeout = float(sys.argv[2])",
    "result = {'url': url, 'ok': False, 'timeout_seconds': timeout}",
    "try:",
    "    with urllib.request.urlopen(url, timeout=timeout) as response:",
    "        body = response.read().decode('utf-8', 'replace').strip()",
    "        result['status'] = int(response.status)",
    "        if body:",
    "            result['body'] = body",
    "        try:",
    "            payload = json.loads(body) if body else {}",
    "        except Exception:",
    "            payload = {}",
    "        result['ready'] = payload.get('ready')",
    "        result['ok'] = response.status == 200 and payload.get('ok') is not False and payload.get('ready') is not False",
    "except Exception as err:",
    "    result['error'] = f'{type(err).__name__}: {err}'",
    "print(json.dumps(result))",
    "raise SystemExit(0 if result['ok'] else 1)",
  ].join("\n");
  const result = spawnSyncText("python3", ["-c", script, url, timeoutSeconds], {
    timeout: probeTimeoutMs,
  });
  try {
    const parsed = JSON.parse(
      `${result.stdout ?? ""}`,
    ) as HealthCheckDiagnostic;
    return {
      url,
      ok: result.status === 0 && parsed.ok === true,
      ready: parsed.ready,
      status: parsed.status,
      body: parsed.body,
      error:
        parsed.error ??
        (result.status === 0
          ? undefined
          : combinedSpawnOutput(result) || "health check failed"),
      timeout_seconds: parsed.timeout_seconds,
    };
  } catch {
    return {
      url,
      ok: result.status === 0,
      error:
        result.status === 0
          ? undefined
          : combinedSpawnOutput(result) || "health check failed",
      timeout_seconds: Number(timeoutSeconds),
    };
  }
}

function checkHealthUrlSync(url: string): boolean {
  return inspectHealthUrlSync(url).ok;
}

function checkHealthSync(
  env: Record<string, string>,
  httpPort?: number,
): boolean {
  const url = healthCheckUrl(env, httpPort);
  return checkHealthUrlSync(url);
}

function inspectProjectHostHealthSync(
  env: Record<string, string>,
  httpPort?: number,
): HealthCheckDiagnostic {
  return inspectHealthUrlSync(healthCheckUrl(env, httpPort));
}

function checkConatRouterHealthSync(
  env: Record<string, string>,
  routerPort?: number,
): boolean {
  return checkHealthUrlSync(conatRouterHealthCheckUrl(env, routerPort));
}

function inspectConatRouterHealthSync(
  env: Record<string, string>,
  routerPort?: number,
): HealthCheckDiagnostic {
  return inspectHealthUrlSync(conatRouterHealthCheckUrl(env, routerPort));
}

function checkConatPersistHealthSync(
  env: Record<string, string>,
  persistHealthPort?: number,
): boolean {
  return checkHealthUrlSync(conatPersistHealthCheckUrl(env, persistHealthPort));
}

function inspectConatPersistHealthSync(
  env: Record<string, string>,
  persistHealthPort?: number,
): HealthCheckDiagnostic {
  return inspectHealthUrlSync(
    conatPersistHealthCheckUrl(env, persistHealthPort),
  );
}

function spawnSyncText(
  command: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
  } = {},
): childProcess.SpawnSyncReturns<string> {
  return processRuntime.spawnSync(command, args, {
    ...opts,
    encoding: "utf8",
  });
}

function combinedSpawnOutput(
  result: childProcess.SpawnSyncReturns<string>,
): string {
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
}

function isPodmanStalePauseState(output: string): boolean {
  const normalized = output.toLowerCase();
  return (
    PODMAN_STALE_STATE_PATTERNS.every((pattern) =>
      normalized.includes(pattern),
    ) ||
    PODMAN_RUNTIME_NAMESPACE_ERROR_PATTERNS.some((pattern) =>
      pattern.test(output),
    )
  );
}

function ensurePodmanHealthy(env: Record<string, string>): void {
  const podmanRuntimeEnv = podmanEnv(env);
  const probeTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_PODMAN_PROBE_TIMEOUT_MS",
    15_000,
  );
  const migrateTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_PODMAN_MIGRATE_TIMEOUT_MS",
    120_000,
  );
  const probe = spawnSyncText("podman", ["ps", "-a"], {
    env: podmanRuntimeEnv,
    timeout: probeTimeoutMs,
  });
  if (probe.status === 0) {
    return;
  }
  const probeOutput = combinedSpawnOutput(probe);
  if (!isPodmanStalePauseState(probeOutput)) {
    throw new Error(
      `podman runtime preflight failed: ${probeOutput || `exit ${probe.status ?? "unknown"}${probe.signal ? ` signal ${probe.signal}` : ""}`}`,
    );
  }
  console.warn(
    "podman reported stale pause-process state after restart; running `podman system migrate`.",
  );
  const migrate = spawnSyncText("podman", ["system", "migrate"], {
    env: podmanRuntimeEnv,
    timeout: migrateTimeoutMs,
  });
  if (migrate.status !== 0) {
    throw new Error(
      `podman system migrate failed: ${combinedSpawnOutput(migrate) || `exit ${migrate.status ?? "unknown"}`}`,
    );
  }
  const verify = spawnSyncText("podman", ["ps", "-a"], {
    env: podmanRuntimeEnv,
    timeout: probeTimeoutMs,
  });
  if (verify.status !== 0) {
    throw new Error(
      `podman still reports invalid internal status after system migrate: ${combinedSpawnOutput(verify) || `exit ${verify.status ?? "unknown"}`}`,
    );
  }
  console.log("podman rootless state repaired with `podman system migrate`.");
}

function terminatePids(pids: number[], label: string): number[] {
  const unique = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 0 && isRunning(pid),
  );
  if (!unique.length) return [];
  for (const pid of unique) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore already-dead processes
    }
  }
  const timeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS",
    15_000,
  );
  const pollMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS",
    100,
  );
  const killTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS",
    5_000,
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = unique.filter(isRunning);
    if (!alive.length) {
      return unique;
    }
    sleepMs(pollMs);
  }
  for (const pid of unique.filter(isRunning)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore already-dead processes
    }
  }
  const killDeadline = Date.now() + killTimeoutMs;
  while (Date.now() < killDeadline) {
    const alive = unique.filter(isRunning);
    if (!alive.length) {
      return unique;
    }
    sleepMs(pollMs);
  }
  throw new Error(
    `failed to stop stray ${label} process(es): ${unique.filter(isRunning).join(", ")}`,
  );
}

function cleanupStrayProcesses(opts: {
  dataDir: string;
  httpPort?: number;
  routerPort?: number;
  persistHealthPort?: number;
  sshPort?: number;
  includeManagedRouter?: boolean;
  includeManagedPersist?: boolean;
  includeAcpWorkers?: boolean;
}): number {
  const {
    dataDir,
    httpPort,
    routerPort,
    persistHealthPort,
    sshPort,
    includeManagedRouter = true,
    includeManagedPersist = true,
    includeAcpWorkers = true,
  } = opts;
  const projectHostPids = terminatePids(
    matchingProjectHostPids(dataDir, httpPort),
    "project-host",
  );
  const routerPids = includeManagedRouter
    ? terminatePids(
        matchingConatRouterPids(dataDir, routerPort),
        "project-host conat router",
      )
    : [];
  const persistPids = includeManagedPersist
    ? terminatePids(
        matchingConatPersistPids(dataDir, persistHealthPort),
        "project-host conat persist",
      )
    : [];
  const acpWorkerPids = includeAcpWorkers
    ? terminatePids(matchingAcpWorkerPids(dataDir), "project-host acp worker")
    : [];
  const sshpiperdPids = terminatePids(
    matchingSshpiperdPids(sshPort),
    "sshpiperd",
  );
  return (
    projectHostPids.length +
    routerPids.length +
    persistPids.length +
    acpWorkerPids.length +
    sshpiperdPids.length
  );
}

function resolveExec(root: string): { command: string; args: string[] } {
  const command =
    process.env.COCALC_PROJECT_HOST_DAEMON_EXEC ?? process.execPath;
  const args: string[] = [];
  if (path.basename(command) === "node") {
    const bundledMain = path.join(root, "main", "index.js");
    if (fs.existsSync(bundledMain)) {
      args.push(bundledMain);
    } else {
      args.push(path.join(root, "dist/main.js"));
    }
  }
  return { command, args };
}

function resolveSupervisedProjectHostExec({
  root,
  command,
  args,
}: {
  root: string;
  command: string;
  args: string[];
}): { command: string; args: string[]; supervised: boolean } {
  const supervisor = path.join(root, "supervisor", "index.js");
  if (!fs.existsSync(supervisor)) {
    return { command, args, supervised: false };
  }
  return {
    command: process.execPath,
    args: [supervisor],
    supervised: true,
  };
}

function withoutHostAgentEnv(
  env: Record<string, string>,
): Record<string, string> {
  const next = { ...env };
  delete next.COCALC_PROJECT_HOST_AGENT;
  delete next.COCALC_PROJECT_HOST_AGENT_INDEX;
  delete next.COCALC_PROJECT_HOST_AGENT_POLL_MS;
  return next;
}

function startManagedConatRouter(opts: {
  dataDir: string;
  env: Record<string, string>;
  routerPidPath: string;
  routerLogPath: string;
  routerHost: string;
  routerPort?: number;
  routerIngressHost: string;
  routerIngressPort?: number;
  projectHostHost: string;
  projectHostPort?: number;
  runtimeRoot?: string;
}): void {
  const {
    dataDir,
    env,
    routerPidPath,
    routerLogPath,
    routerHost,
    routerPort,
    routerIngressHost,
    routerIngressPort,
    projectHostHost,
    projectHostPort,
  } = opts;
  if (routerPort == null) {
    throw new Error(
      "managed conat router requires COCALC_PROJECT_HOST_CONAT_ROUTER_PORT",
    );
  }
  if (fs.existsSync(routerPidPath)) {
    const pid = Number(fs.readFileSync(routerPidPath, "utf8"));
    if (pid && isRunning(pid)) {
      if (checkConatRouterHealthSync(env, routerPort)) {
        console.log(
          `project-host conat router already running and healthy (pid ${pid}); leaving it running.`,
        );
        return;
      }
      throw new Error(
        `project-host conat router already running (pid ${pid}); stop it first or remove ${routerPidPath}`,
      );
    }
    fs.rmSync(routerPidPath, { force: true });
  }
  try {
    if (fs.existsSync(routerLogPath)) {
      fs.unlinkSync(routerLogPath);
    }
  } catch (err) {
    console.error(`warning: unable to truncate log at ${routerLogPath}:`, err);
  }
  const { stdout, stderr } = openComponentStdio({
    dataDir: path.dirname(routerLogPath),
    logPath: routerLogPath,
  });
  const root = opts.runtimeRoot ?? projectHostRuntimeRoot(env);
  const { command, args } = resolveExec(root);
  const childEnv = withoutHostAgentEnv(env);
  const child = processRuntime.spawn(command, args, {
    cwd: root,
    env: {
      ...childEnv,
      HOST: routerHost,
      PORT: String(routerPort),
      DEBUG_FILE: routerLogPath,
      COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      ...(routerIngressPort != null && projectHostPort != null
        ? {
            COCALC_PROJECT_HOST_CONAT_ROUTER_PUBLIC_INGRESS: "1",
            COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_HOST: routerIngressHost,
            COCALC_PROJECT_HOST_CONAT_ROUTER_INGRESS_PORT:
              String(routerIngressPort),
            COCALC_PROJECT_HOST_CONAT_ROUTER_UPSTREAM_URL: `http://${projectHostHost}:${projectHostPort}`,
          }
        : {}),
    },
    argv0: getProjectHostProcessTitle({
      env: {
        ...childEnv,
        COCALC_PROJECT_HOST_CONAT_ROUTER_DAEMON: "1",
      },
    }),
    detached: true,
    stdio: ["ignore", stdout, stderr],
  });
  child.unref();
  fs.writeFileSync(routerPidPath, String(child.pid));
  try {
    fs.chmodSync(routerPidPath, 0o600);
  } catch {
    // best effort
  }
  recordDaemonEvent(dataDir, {
    component: "conat-router",
    action: "started",
    message: "started managed conat-router",
    pid: child.pid,
    metadata: {
      router_host: routerHost,
      router_port: routerPort,
      ingress_host: routerIngressHost,
      ingress_port: routerIngressPort,
      upstream_host: projectHostHost,
      upstream_port: projectHostPort,
    },
  });
  try {
    waitForHealthCheckSync(() => checkConatRouterHealthSync(env, routerPort), {
      timeoutMs: getPositiveIntEnv(
        "COCALC_PROJECT_HOST_CONAT_ROUTER_STARTUP_TIMEOUT_MS",
        60_000,
      ),
      pollMs: getPositiveIntEnv(
        "COCALC_PROJECT_HOST_CONAT_ROUTER_STARTUP_POLL_MS",
        250,
      ),
      pid: child.pid,
      label: "project-host conat router",
    });
  } catch (err) {
    fs.rmSync(routerPidPath, { force: true });
    try {
      if (child.pid && isRunning(child.pid)) {
        process.kill(child.pid, "SIGTERM");
      }
    } catch {
      // ignore best-effort cleanup failures
    }
    throw err;
  }
  console.log(
    `project-host conat router started (pid ${child.pid}); log=${routerLogPath}`,
  );
}

function ensureManagedConatRouter(opts: {
  env: Record<string, string>;
  dataDir: string;
  routerPidPath: string;
  routerLogPath: string;
  routerHost: string;
  routerPort?: number;
  routerIngressHost: string;
  routerIngressPort?: number;
  projectHostHost: string;
  projectHostPort?: number;
  options?: EnsureOptions;
}): void {
  const {
    env,
    dataDir,
    routerPidPath,
    routerLogPath,
    routerHost,
    routerPort,
    routerIngressHost,
    routerIngressPort,
    projectHostHost,
    projectHostPort,
  } = opts;
  const pid = fs.existsSync(routerPidPath)
    ? Number(fs.readFileSync(routerPidPath, "utf8"))
    : undefined;
  if (pid && isRunning(pid)) {
    const diagnostic = inspectConatRouterHealthSync(env, routerPort);
    if (diagnostic.ok) {
      resetHealthFailureStreak(dataDir, "conat-router");
      if (!opts.options?.quietHealthy) {
        console.log(`project-host conat router healthy (pid ${pid})`);
      }
      return;
    }
    const failure = noteHealthFailure(dataDir, "conat-router");
    console.warn(
      failure.shouldRestart
        ? `project-host conat router pid ${pid} failed health checks ${failure.failures}/${failure.allowedFailures}; restarting.`
        : `project-host conat router pid ${pid} failed health check ${failure.failures}/${failure.allowedFailures}; deferring restart.`,
      diagnostic,
    );
    recordDaemonEvent(dataDir, {
      component: "conat-router",
      action: "health_check_failed",
      message: "managed conat-router health check failed",
      pid,
      health: diagnostic,
      metadata: {
        consecutive_failures: failure.failures,
        restart_after_failures: failure.allowedFailures,
      },
    });
    if (!failure.shouldRestart) {
      return;
    }
    recordDaemonEvent(dataDir, {
      component: "conat-router",
      action: "restart_requested",
      message: "managed conat-router health check failed",
      pid,
      health: diagnostic,
      metadata: {
        consecutive_failures: failure.failures,
        restart_after_failures: failure.allowedFailures,
      },
    });
    captureProcessForensics({
      dataDir,
      component: "conat-router",
      pid,
      health: diagnostic,
    });
    resetHealthFailureStreak(dataDir, "conat-router");
    stopManagedConatRouter({
      dataDir,
      routerPidPath,
      routerPort,
    });
    startManagedConatRouter({
      dataDir,
      env,
      routerPidPath,
      routerLogPath,
      routerHost,
      routerPort,
      routerIngressHost,
      routerIngressPort,
      projectHostHost,
      projectHostPort,
    });
    return;
  }
  resetHealthFailureStreak(dataDir, "conat-router");
  if (fs.existsSync(routerPidPath)) {
    console.warn(
      `project-host conat router pid file is stale at ${routerPidPath}; recovering.`,
    );
    recordDaemonEvent(dataDir, {
      component: "conat-router",
      action: "stale_pid",
      message: "managed conat-router pid file was stale",
      metadata: { pid_path: routerPidPath },
    });
  } else {
    console.warn("project-host conat router is not running; starting it.");
    recordDaemonEvent(dataDir, {
      component: "conat-router",
      action: "missing_process",
      message: "managed conat-router was not running",
    });
  }
  fs.rmSync(routerPidPath, { force: true });
  terminatePids(
    matchingConatRouterPids(dataDir, routerPort),
    "project-host conat router",
  );
  startManagedConatRouter({
    dataDir,
    env,
    routerPidPath,
    routerLogPath,
    routerHost,
    routerPort,
    routerIngressHost,
    routerIngressPort,
    projectHostHost,
    projectHostPort,
  });
}

function stopManagedConatRouter({
  dataDir,
  routerPidPath,
  routerPort,
}: {
  dataDir: string;
  routerPidPath: string;
  routerPort?: number;
}): void {
  if (!fs.existsSync(routerPidPath)) {
    const cleaned = terminatePids(
      matchingConatRouterPids(dataDir, routerPort),
      "project-host conat router",
    );
    if (cleaned.length > 0) {
      console.log(
        `Stopped ${cleaned.length} stray project-host conat router process(es).`,
      );
    }
    return;
  }
  const pid = Number(fs.readFileSync(routerPidPath, "utf8"));
  if (!pid || !isRunning(pid)) {
    fs.rmSync(routerPidPath, { force: true });
    const cleaned = terminatePids(
      matchingConatRouterPids(dataDir, routerPort),
      "project-host conat router",
    );
    if (cleaned.length > 0) {
      console.log(
        `Removed stale router pid file and stopped ${cleaned.length} stray project-host conat router process(es).`,
      );
    }
    return;
  }
  const stopTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS",
    15_000,
  );
  const killTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS",
    5_000,
  );
  const pollMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS",
    100,
  );
  process.kill(pid, "SIGTERM");
  if (!waitForExit(pid, stopTimeoutMs, pollMs)) {
    process.kill(pid, "SIGKILL");
    if (!waitForExit(pid, killTimeoutMs, pollMs)) {
      throw new Error(
        `project-host conat router pid ${pid} did not exit after SIGKILL`,
      );
    }
    console.log(`Sent SIGKILL to project-host conat router (pid ${pid}).`);
  } else {
    console.log(`Sent SIGTERM to project-host conat router (pid ${pid}).`);
  }
  fs.rmSync(routerPidPath, { force: true });
  terminatePids(
    matchingConatRouterPids(dataDir, routerPort),
    "project-host conat router",
  );
}

function startManagedConatPersist(opts: {
  dataDir: string;
  env: Record<string, string>;
  persistPidPath: string;
  persistLogPath: string;
  persistHealthHost: string;
  persistHealthPort?: number;
  runtimeRoot?: string;
  runtimeVersion?: string;
}): void {
  const {
    dataDir,
    env,
    persistPidPath,
    persistLogPath,
    persistHealthHost,
    persistHealthPort,
  } = opts;
  if (persistHealthPort == null) {
    throw new Error(
      "managed conat persist requires COCALC_PROJECT_HOST_CONAT_PERSIST_HEALTH_PORT",
    );
  }

  if (fs.existsSync(persistPidPath)) {
    const pid = Number(fs.readFileSync(persistPidPath, "utf8"));
    if (pid && isRunning(pid)) {
      if (checkConatPersistHealthSync(env, persistHealthPort)) {
        console.log(
          `project-host conat persist already running and healthy (pid ${pid}); leaving it running.`,
        );
        return;
      }
      throw new Error(
        `project-host conat persist already running (pid ${pid}); stop it first or remove ${persistPidPath}`,
      );
    }
    fs.rmSync(persistPidPath, { force: true });
  }
  let previousLogPath: string | undefined;
  try {
    previousLogPath = archivePreviousComponentLog(
      dataDir,
      persistLogPath,
      CONAT_PERSIST_LOG_HISTORY_PREFIX,
    );
  } catch (err) {
    console.error(
      `warning: unable to archive existing log at ${persistLogPath}; preserving it by appending:`,
      err,
    );
  }
  const { stdout, stderr } = openComponentStdio({
    dataDir,
    logPath: persistLogPath,
    archivePrefix: CONAT_PERSIST_STDIO_HISTORY_PREFIX,
  });
  const root = opts.runtimeRoot ?? projectHostRuntimeRoot(env);
  // never a bundle from before persist volumes once histories moved into them
  assertBundleKeepsPersistVolumes(root, { dataDir, env });
  const selectedVersion =
    opts.runtimeVersion ?? selectedProjectHostVersion(env);
  const persistExec = resolveExec(root);
  const { command, args, supervised } = resolveSupervisedProjectHostExec({
    root,
    ...persistExec,
  });
  const childEnv = withoutHostAgentEnv(env);
  const persistDaemonEnv = {
    ...childEnv,
    COCALC_PERSIST_MAINTENANCE_ENABLED:
      childEnv.COCALC_PERSIST_MAINTENANCE_ENABLED ?? "1",
    COCALC_PERSIST_MAINTENANCE_DRY_RUN:
      childEnv.COCALC_PERSIST_MAINTENANCE_DRY_RUN ?? "1",
    HOST: persistHealthHost,
    PORT: String(persistHealthPort),
    DEBUG_FILE: persistLogPath,
    COCALC_PROJECT_HOST_CONAT_PERSIST_DAEMON: "1",
  };
  const child = processRuntime.spawn(command, args, {
    cwd: root,
    env: {
      ...persistDaemonEnv,
      ...(supervised
        ? {
            COCALC_PROJECT_HOST_SUPERVISED_COMMAND: persistExec.command,
            COCALC_PROJECT_HOST_SUPERVISED_ARGS: JSON.stringify(
              persistExec.args,
            ),
            COCALC_PROJECT_HOST_SUPERVISED_CWD: root,
            COCALC_PROJECT_HOST_SUPERVISED_VERSION: selectedVersion ?? "",
            COCALC_PROJECT_HOST_SUPERVISED_COMPONENT: "conat-persist",
            COCALC_PROJECT_HOST_SUPERVISED_PID_PATH: path.join(
              dataDir,
              "conat-persist-app.pid",
            ),
          }
        : {}),
    },
    argv0: getProjectHostProcessTitle({ env: persistDaemonEnv }),
    detached: true,
    stdio: ["ignore", stdout, stderr],
  });
  child.unref();
  fs.writeFileSync(persistPidPath, String(child.pid));
  try {
    fs.chmodSync(persistPidPath, 0o600);
  } catch {
    // best effort
  }
  recordDaemonEvent(dataDir, {
    component: "conat-persist",
    action: "started",
    message: "started managed conat-persist",
    pid: child.pid,
    selected_version: selectedVersion,
    metadata: {
      health_host: persistHealthHost,
      health_port: persistHealthPort,
      supervised,
      log_path: persistLogPath,
      previous_log_path: previousLogPath,
    },
  });
  try {
    waitForHealthCheckSync(
      () => checkConatPersistHealthSync(env, persistHealthPort),
      {
        timeoutMs: getPositiveIntEnv(
          "COCALC_PROJECT_HOST_CONAT_PERSIST_STARTUP_TIMEOUT_MS",
          60_000,
        ),
        pollMs: getPositiveIntEnv(
          "COCALC_PROJECT_HOST_CONAT_PERSIST_STARTUP_POLL_MS",
          250,
        ),
        pid: child.pid,
        label: "project-host conat persist",
      },
    );
  } catch (err) {
    fs.rmSync(persistPidPath, { force: true });
    try {
      if (child.pid && isRunning(child.pid)) {
        process.kill(child.pid, "SIGTERM");
      }
    } catch {
      // ignore best-effort cleanup failures
    }
    throw err;
  }
  console.log(
    `project-host conat persist started (pid ${child.pid}); log=${persistLogPath}`,
  );
}

function ensureManagedConatPersist(opts: {
  env: Record<string, string>;
  dataDir: string;
  persistPidPath: string;
  persistLogPath: string;
  persistHealthHost: string;
  persistHealthPort?: number;
  options?: EnsureOptions;
}): void {
  const {
    env,
    dataDir,
    persistPidPath,
    persistLogPath,
    persistHealthHost,
    persistHealthPort,
  } = opts;
  const pid = fs.existsSync(persistPidPath)
    ? Number(fs.readFileSync(persistPidPath, "utf8"))
    : undefined;
  if (pid && isRunning(pid)) {
    const diagnostic = inspectConatPersistHealthSync(env, persistHealthPort);
    if (diagnostic.ok) {
      resetHealthFailureStreak(dataDir, "conat-persist");
      if (!opts.options?.quietHealthy) {
        console.log(`project-host conat persist healthy (pid ${pid})`);
      }
      return;
    }
    const failure = noteHealthFailure(dataDir, "conat-persist");
    console.warn(
      failure.shouldRestart
        ? `project-host conat persist pid ${pid} failed health checks ${failure.failures}/${failure.allowedFailures}; restarting.`
        : `project-host conat persist pid ${pid} failed health check ${failure.failures}/${failure.allowedFailures}; deferring restart.`,
      diagnostic,
    );
    recordDaemonEvent(dataDir, {
      component: "conat-persist",
      action: "health_check_failed",
      message: "managed conat-persist health check failed",
      pid,
      health: diagnostic,
      metadata: {
        consecutive_failures: failure.failures,
        restart_after_failures: failure.allowedFailures,
      },
    });
    if (!failure.shouldRestart) {
      return;
    }
    recordDaemonEvent(dataDir, {
      component: "conat-persist",
      action: "restart_requested",
      message: "managed conat-persist health check failed",
      pid,
      health: diagnostic,
      metadata: {
        consecutive_failures: failure.failures,
        restart_after_failures: failure.allowedFailures,
      },
    });
    captureProcessForensics({
      dataDir,
      component: "conat-persist",
      pid,
      health: diagnostic,
    });
    resetHealthFailureStreak(dataDir, "conat-persist");
    stopManagedConatPersist({
      dataDir,
      persistPidPath,
      persistHealthPort,
    });
    startManagedConatPersist({
      dataDir,
      env,
      persistPidPath,
      persistLogPath,
      persistHealthHost,
      persistHealthPort,
    });
    return;
  }
  resetHealthFailureStreak(dataDir, "conat-persist");
  if (fs.existsSync(persistPidPath)) {
    console.warn(
      `project-host conat persist pid file is stale at ${persistPidPath}; recovering.`,
    );
    recordDaemonEvent(dataDir, {
      component: "conat-persist",
      action: "stale_pid",
      message: "managed conat-persist pid file was stale",
      metadata: { pid_path: persistPidPath },
    });
  } else {
    console.warn("project-host conat persist is not running; starting it.");
    recordDaemonEvent(dataDir, {
      component: "conat-persist",
      action: "missing_process",
      message: "managed conat-persist was not running",
    });
  }
  fs.rmSync(persistPidPath, { force: true });
  terminatePids(
    matchingConatPersistPids(dataDir, persistHealthPort),
    "project-host conat persist",
  );
  startManagedConatPersist({
    dataDir,
    env,
    persistPidPath,
    persistLogPath,
    persistHealthHost,
    persistHealthPort,
  });
}

function stopManagedConatPersist({
  dataDir,
  persistPidPath,
  persistHealthPort,
}: {
  dataDir: string;
  persistPidPath: string;
  persistHealthPort?: number;
}): void {
  if (!fs.existsSync(persistPidPath)) {
    const cleaned = terminatePids(
      matchingConatPersistPids(dataDir, persistHealthPort),
      "project-host conat persist",
    );
    if (cleaned.length > 0) {
      console.log(
        `Stopped ${cleaned.length} stray project-host conat persist process(es).`,
      );
    }
    return;
  }
  const pid = Number(fs.readFileSync(persistPidPath, "utf8"));
  if (!pid || !isRunning(pid)) {
    fs.rmSync(persistPidPath, { force: true });
    const cleaned = terminatePids(
      matchingConatPersistPids(dataDir, persistHealthPort),
      "project-host conat persist",
    );
    if (cleaned.length > 0) {
      console.log(
        `Removed stale persist pid file and stopped ${cleaned.length} stray project-host conat persist process(es).`,
      );
    }
    return;
  }
  const stopTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS",
    15_000,
  );
  const killTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS",
    5_000,
  );
  const pollMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS",
    100,
  );
  process.kill(pid, "SIGTERM");
  if (!waitForExit(pid, stopTimeoutMs, pollMs)) {
    process.kill(pid, "SIGKILL");
    if (!waitForExit(pid, killTimeoutMs, pollMs)) {
      throw new Error(
        `project-host conat persist pid ${pid} did not exit after SIGKILL`,
      );
    }
    console.log(`Sent SIGKILL to project-host conat persist (pid ${pid}).`);
  } else {
    console.log(`Sent SIGTERM to project-host conat persist (pid ${pid}).`);
  }
  fs.rmSync(persistPidPath, { force: true });
  terminatePids(
    matchingConatPersistPids(dataDir, persistHealthPort),
    "project-host conat persist",
  );
}

export function restartManagedLocalConatRouter(
  index = 0,
  options?: { desiredVersion?: string },
): void {
  const {
    env,
    dataDir,
    managedRouter,
    routerHost,
    routerIngressHost,
    routerIngressPort,
    routerLogPath,
    routerPidPath,
    routerPort,
    projectHostHost,
    projectHostPort,
  } = resolveEnv(index);
  if (!managedRouter) {
    throw new Error(
      "project-host conat router is not using managed local mode",
    );
  }
  const runtimeRoot = projectHostRuntimeRootForVersion(
    env,
    options?.desiredVersion,
  );
  // Under the control lock: the host agent respawns a managed process as soon
  // as it exits, and must not start a second router between our stop and start.
  withDaemonControlLock(index, () => {
    stopManagedConatRouter({
      dataDir,
      routerPidPath,
      routerPort,
    });
    startManagedConatRouter({
      dataDir,
      env,
      routerPidPath,
      routerLogPath,
      routerHost,
      routerPort,
      routerIngressHost,
      routerIngressPort,
      projectHostHost,
      projectHostPort,
      runtimeRoot,
    });
  });
}

export function restartManagedLocalConatPersist(
  index = 0,
  options?: { desiredVersion?: string },
): void {
  const {
    env,
    dataDir,
    managedPersist,
    persistHealthHost,
    persistHealthPort,
    persistLogPath,
    persistPidPath,
  } = resolveEnv(index);
  if (!managedPersist) {
    throw new Error(
      "project-host conat persist is not using managed local mode",
    );
  }
  const runtimeRoot = projectHostRuntimeRootForVersion(
    env,
    options?.desiredVersion,
  );
  // see restartManagedLocalConatRouter
  withDaemonControlLock(index, () => {
    stopManagedConatPersist({
      dataDir,
      persistPidPath,
      persistHealthPort,
    });
    startManagedConatPersist({
      dataDir,
      env,
      persistPidPath,
      persistLogPath,
      persistHealthHost,
      persistHealthPort,
      runtimeRoot,
      runtimeVersion: options?.desiredVersion,
    });
  });
}

export function inspectProjectHostRuntime(
  index = 0,
): ProjectHostRuntimeInspection {
  const { env, dataDir, pidPath, projectHostPort } = resolveEnv(index);
  const selectedVersion = selectedVersionFromLink(
    projectHostCurrentLinkPath(env),
  );
  const runningPid = fs.existsSync(pidPath)
    ? Number(fs.readFileSync(pidPath, "utf8"))
    : undefined;
  const alivePid =
    runningPid && Number.isInteger(runningPid) && isRunning(runningPid)
      ? runningPid
      : undefined;
  return {
    dataDir,
    currentVersion: selectedVersion,
    runningPid: alivePid,
    runningVersion: alivePid
      ? inferProjectHostBundleVersionFromPid(alivePid)
      : undefined,
    healthy: alivePid ? checkHealthSync(env, projectHostPort) : false,
  };
}

export function restartProjectHost(index = 0, options?: StopOptions): void {
  withDaemonControlLock(index, () => {
    stopDaemonWithOptions(index, options);
    startDaemon(index);
  });
}

export function startDaemon(index = 0): void {
  const {
    env,
    dataDir,
    logPath,
    pidPath,
    httpPort,
    projectHostHost,
    projectHostPort,
    managedPersist,
    persistHealthHost,
    persistHealthPort,
    persistLogPath,
    persistPidPath,
    managedRouter,
    routerHost,
    routerIngressHost,
    routerIngressPort,
    routerLogPath,
    routerPidPath,
    routerPort,
  } = resolveEnv(index);
  // never a bundle from before persist volumes once histories moved into
  // them, before starting anything
  assertBundleKeepsPersistVolumes(projectHostRuntimeRoot(env), {
    dataDir,
    env,
  });
  if (managedRouter) {
    ensureManagedConatRouter({
      env,
      dataDir,
      routerPidPath,
      routerLogPath,
      routerHost,
      routerPort,
      routerIngressHost,
      routerIngressPort,
      projectHostHost,
      projectHostPort,
    });
  }
  if (managedPersist) {
    ensureManagedConatPersist({
      env,
      dataDir,
      persistPidPath,
      persistLogPath,
      persistHealthHost,
      persistHealthPort,
    });
  }
  if (fs.existsSync(pidPath)) {
    const pid = Number(fs.readFileSync(pidPath, "utf8"));
    if (pid && isRunning(pid)) {
      if (
        checkHealthSync(env, projectHostPort) &&
        (!managedRouter || checkConatRouterHealthSync(env, routerPort)) &&
        (!managedPersist || checkConatPersistHealthSync(env, persistHealthPort))
      ) {
        console.log(
          `project-host already running and healthy (pid ${pid}); leaving it running.`,
        );
        return;
      }
      throw new Error(
        `project-host already running (pid ${pid}); stop it first or remove ${pidPath}`,
      );
    }
    fs.rmSync(pidPath, { force: true });
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
  } catch {
    // best effort
  }
  let previousLogPath: string | undefined;
  try {
    previousLogPath = archivePreviousComponentLog(dataDir, logPath);
  } catch (err) {
    console.error(
      `warning: unable to archive existing log at ${logPath}; preserving it by appending:`,
      err,
    );
  }
  const { stdout, stderr } = openComponentStdio({
    dataDir,
    logPath,
    archivePrefix: PROJECT_HOST_STDIO_HISTORY_PREFIX,
  });
  ensurePodmanHealthy(env);
  const root = projectHostRuntimeRoot(env);
  const selectedVersion = selectedProjectHostVersion(env);
  const appExec = resolveExec(root);
  const { command, args, supervised } = resolveSupervisedProjectHostExec({
    root,
    ...appExec,
  });
  const childEnv = withoutHostAgentEnv(env);
  const child = processRuntime.spawn(command, args, {
    cwd: root,
    env: {
      ...childEnv,
      HOST: projectHostHost,
      PORT: String(projectHostPort ?? httpPort ?? 9002),
      ...(httpPort != null
        ? {
            COCALC_PROJECT_HOST_PUBLIC_HTTP_PORT: String(httpPort),
          }
        : {}),
      ...(supervised
        ? {
            COCALC_PROJECT_HOST_SUPERVISED_COMMAND: appExec.command,
            COCALC_PROJECT_HOST_SUPERVISED_ARGS: JSON.stringify(appExec.args),
            COCALC_PROJECT_HOST_SUPERVISED_CWD: root,
            COCALC_PROJECT_HOST_SUPERVISED_VERSION: selectedVersion ?? "",
            COCALC_PROJECT_HOST_APP_PID_PATH: path.join(
              dataDir,
              "project-host-app.pid",
            ),
          }
        : {}),
    },
    argv0: getProjectHostProcessTitle({ env: childEnv }),
    detached: true,
    stdio: ["ignore", stdout, stderr],
  });
  observeProjectHostSpawn(dataDir, child, selectedVersion);
  child.unref();
  fs.writeFileSync(pidPath, String(child.pid));
  try {
    fs.chmodSync(pidPath, 0o600);
  } catch {
    // best effort
  }
  recordDaemonEvent(dataDir, {
    component: "project-host",
    action: "started",
    message: "started project-host",
    pid: child.pid,
    selected_version: selectedVersion,
    metadata: {
      host: projectHostHost,
      app_port: projectHostPort ?? httpPort ?? 9002,
      public_http_port: httpPort,
      log_path: logPath,
      previous_log_path: previousLogPath,
    },
  });
  console.log(`project-host started (pid ${child.pid}); log=${logPath}`);
}

// Marks a managed process that should exist but has no valid pid file: it is
// never running.
export const MISSING_DAEMON_PID = 0;

// What the host agent watches between its full passes so it can respawn a
// managed process as soon as it exits instead of on the next poll: one entry
// per process it keeps alive (project-host and, when managed here, the conat
// router and persist server).  A dead pid stays in the list, and a missing or
// invalid pid file is MISSING_DAEMON_PID, so either makes the next pass come
// early.  Cheap: reads a few small files.
export function managedDaemonWatchPids(index = 0): number[] {
  const {
    pidPath,
    managedRouter,
    routerPidPath,
    managedPersist,
    persistPidPath,
  } = resolveEnv(index);
  const paths = [pidPath];
  if (managedRouter) paths.push(routerPidPath);
  if (managedPersist) paths.push(persistPidPath);
  return paths.map((path) => {
    try {
      const pid = Number(fs.readFileSync(path, "utf8"));
      return Number.isInteger(pid) && pid > 0 ? pid : MISSING_DAEMON_PID;
    } catch {
      return MISSING_DAEMON_PID;
    }
  });
}

export function isDaemonPidRunning(pid: number): boolean {
  // Never pass 0 or a negative pid to kill(): they mean a process group or
  // every process.
  return Number.isInteger(pid) && pid > 0 && isRunning(pid);
}

export function ensureDaemon(index = 0, options?: EnsureOptions): void {
  withDaemonControlLock(index, () => ensureDaemonWithOptions(index, options));
}

function ensureDaemonWithOptions(index = 0, options?: EnsureOptions): void {
  const {
    env,
    dataDir,
    pidPath,
    projectHostHost,
    projectHostPort,
    persistHealthHost,
    persistHealthPort,
    persistLogPath,
    persistPidPath,
    sshPort,
    managedPersist,
    managedRouter,
    routerHost,
    routerIngressHost,
    routerIngressPort,
    routerLogPath,
    routerPidPath,
    routerPort,
  } = resolveEnv(index);
  if (managedRouter) {
    ensureManagedConatRouter({
      env,
      dataDir,
      routerPidPath,
      routerLogPath,
      routerHost,
      routerPort,
      routerIngressHost,
      routerIngressPort,
      projectHostHost,
      projectHostPort,
      options,
    });
  }
  if (managedPersist) {
    ensureManagedConatPersist({
      env,
      dataDir,
      persistPidPath,
      persistLogPath,
      persistHealthHost,
      persistHealthPort,
      options,
    });
  }
  const pid = fs.existsSync(pidPath)
    ? Number(fs.readFileSync(pidPath, "utf8"))
    : undefined;
  if (pid && isRunning(pid)) {
    const selectedVersion = selectedProjectHostVersion(env);
    const runningVersion = inferProjectHostBundleVersionFromCmdline(
      readProcCmdline(pid),
    );
    const diagnostic = inspectProjectHostHealthSync(env, projectHostPort);
    if (diagnostic.ok) {
      resetHealthFailureStreak(dataDir, "project-host");
      if (!options?.quietHealthy) {
        console.log(`project-host healthy (pid ${pid})`);
      }
      return;
    }
    const warmupMs = getPositiveIntEnv(
      "COCALC_PROJECT_HOST_DAEMON_STARTUP_GRACE_MS",
      60_000,
    );
    const ageMs = pidFileAgeMs(pidPath);
    if (ageMs != null && ageMs < warmupMs) {
      resetHealthFailureStreak(dataDir, "project-host");
      console.warn(
        `project-host pid ${pid} is still warming up (${Math.floor(ageMs / 1000)}s < ${Math.floor(warmupMs / 1000)}s); deferring restart.`,
        diagnostic,
      );
      recordDaemonEvent(dataDir, {
        component: "project-host",
        action: "warming_up",
        message: "project-host is unhealthy during startup grace period",
        pid,
        selected_version: selectedVersion,
        running_version: runningVersion,
        health: diagnostic,
        metadata: {
          pid_file_age_ms: ageMs,
          warmup_ms: warmupMs,
        },
      });
      return;
    }
    const activeActivity = recentActivitySnapshotForPid(dataDir, pid);
    if (activeActivity) {
      resetHealthFailureStreak(dataDir, "project-host");
      console.warn(
        `project-host pid ${pid} health check failed during active start/stop workload; deferring restart.`,
        {
          selected_version: selectedVersion,
          running_version: runningVersion,
          health: diagnostic,
          activity: activeActivity,
        },
      );
      recordDaemonEvent(dataDir, {
        component: "project-host",
        action: "health_check_failed",
        message:
          "project-host health check failed during active start/stop workload",
        pid,
        selected_version: selectedVersion,
        running_version: runningVersion,
        health: diagnostic,
        metadata: {
          deferred_for_active_operations: true,
          ...activeActivity,
        },
      });
      return;
    }
    const failure = noteHealthFailure(dataDir, "project-host");
    console.warn(
      failure.shouldRestart
        ? `project-host pid ${pid} failed health checks ${failure.failures}/${failure.allowedFailures}; restarting.`
        : `project-host pid ${pid} failed health check ${failure.failures}/${failure.allowedFailures}; deferring restart.`,
      {
        selected_version: selectedVersion,
        running_version: runningVersion,
        health: diagnostic,
      },
    );
    recordDaemonEvent(dataDir, {
      component: "project-host",
      action: "health_check_failed",
      message: "project-host health check failed",
      pid,
      selected_version: selectedVersion,
      running_version: runningVersion,
      health: diagnostic,
      metadata: {
        consecutive_failures: failure.failures,
        restart_after_failures: failure.allowedFailures,
      },
    });
    if (!failure.shouldRestart) {
      return;
    }
    recordDaemonEvent(dataDir, {
      component: "project-host",
      action: "restart_requested",
      message: "project-host health check failed",
      pid,
      selected_version: selectedVersion,
      running_version: runningVersion,
      health: diagnostic,
      metadata: {
        consecutive_failures: failure.failures,
        restart_after_failures: failure.allowedFailures,
      },
    });
    captureProcessForensics({
      dataDir,
      component: "project-host",
      pid,
      health: diagnostic,
      selectedVersion,
      runningVersion,
    });
    resetHealthFailureStreak(dataDir, "project-host");
    stopDaemonWithOptions(index, {
      preserveManagedAuxiliaryDaemons: options?.preserveManagedAuxiliaryDaemons,
      preserveAcpWorkers: options?.preserveAcpWorkers !== false,
    });
    startDaemon(index);
    return;
  }
  resetHealthFailureStreak(dataDir, "project-host");
  if (fs.existsSync(pidPath)) {
    console.warn(`project-host pid file is stale at ${pidPath}; recovering.`);
    recordDaemonEvent(dataDir, {
      component: "project-host",
      action: "stale_pid",
      message: "project-host pid file was stale",
      pid: Number.isInteger(pid) ? pid : undefined,
      metadata: { pid_path: pidPath },
    });
  } else {
    console.warn("project-host is not running; starting it.");
    recordDaemonEvent(dataDir, {
      component: "project-host",
      action: "missing_process",
      message: "project-host was not running",
    });
  }
  fs.rmSync(pidPath, { force: true });
  const cleaned = cleanupStrayProcesses({
    dataDir,
    httpPort: projectHostPort,
    routerPort,
    persistHealthPort,
    sshPort,
    includeManagedRouter:
      !managedRouter || !options?.preserveManagedAuxiliaryDaemons,
    includeManagedPersist:
      !managedPersist || !options?.preserveManagedAuxiliaryDaemons,
    includeAcpWorkers: options?.preserveAcpWorkers === false,
  });
  if (cleaned > 0) {
    console.warn(
      `Stopped ${cleaned} stray project-host process(es) before restart.`,
    );
  }
  startDaemon(index);
}

function stopHostAgentProcess({
  dataDir,
  agentPidPath,
}: {
  dataDir: string;
  agentPidPath: string;
}): void {
  if (!fs.existsSync(agentPidPath)) {
    const cleaned = terminatePids(
      matchingHostAgentPids(dataDir),
      "project-host host-agent",
    );
    if (cleaned.length > 0) {
      console.log(
        `Stopped ${cleaned.length} stray project-host host-agent process(es).`,
      );
    }
    return;
  }
  const pid = Number(fs.readFileSync(agentPidPath, "utf8"));
  if (!pid || !isRunning(pid)) {
    fs.rmSync(agentPidPath, { force: true });
    const cleaned = terminatePids(
      matchingHostAgentPids(dataDir),
      "project-host host-agent",
    );
    if (cleaned.length > 0) {
      console.log(
        `Removed stale host-agent pid file and stopped ${cleaned.length} stray project-host host-agent process(es).`,
      );
    }
    return;
  }
  const stopTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS",
    15_000,
  );
  const killTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS",
    5_000,
  );
  const pollMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS",
    100,
  );
  process.kill(pid, "SIGTERM");
  if (!waitForExit(pid, stopTimeoutMs, pollMs)) {
    process.kill(pid, "SIGKILL");
    if (!waitForExit(pid, killTimeoutMs, pollMs)) {
      throw new Error(
        `project-host host-agent pid ${pid} did not exit after SIGKILL`,
      );
    }
    console.log(`Sent SIGKILL to project-host host-agent (pid ${pid}).`);
  } else {
    console.log(`Sent SIGTERM to project-host host-agent (pid ${pid}).`);
  }
  fs.rmSync(agentPidPath, { force: true });
  terminatePids(matchingHostAgentPids(dataDir), "project-host host-agent");
}

export function startHostAgent(index = 0): void {
  const { env, dataDir, agentLogPath, agentPidPath } = resolveEnv(index);
  if (fs.existsSync(agentPidPath)) {
    const pid = Number(fs.readFileSync(agentPidPath, "utf8"));
    if (pid && isRunning(pid)) {
      console.log(
        `project-host host-agent already running (pid ${pid}); leaving it running.`,
      );
      return;
    }
    fs.rmSync(agentPidPath, { force: true });
  }
  const cleaned = terminatePids(
    matchingHostAgentPids(dataDir),
    "project-host host-agent",
  );
  if (cleaned.length > 0) {
    console.warn(
      `Stopped ${cleaned.length} stray project-host host-agent process(es) before start.`,
    );
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Keep the previous agent's log: deleting it lost the only record of why
  // the whole stack was restarted.
  try {
    archivePreviousComponentLog(
      dataDir,
      agentLogPath,
      HOST_AGENT_LOG_HISTORY_PREFIX,
    );
  } catch (err) {
    console.error(
      `warning: unable to archive existing log at ${agentLogPath}; preserving it by appending:`,
      err,
    );
  }
  const stdout = fs.openSync(agentLogPath, "a");
  const stderr = fs.openSync(agentLogPath, "a");
  try {
    fs.chmodSync(agentLogPath, 0o600);
  } catch {
    // best effort
  }
  const root = projectHostRuntimeRoot(env);
  const { command, args } = resolveExec(root);
  const agentEnv: Record<string, string> = {
    ...env,
    COCALC_PROJECT_HOST_AGENT: "1",
    COCALC_PROJECT_HOST_AGENT_INDEX: String(index),
  };
  const child = processRuntime.spawn(
    command,
    [...args, "--index", String(index)],
    {
      cwd: root,
      env: agentEnv,
      argv0: getProjectHostProcessTitle({ env: agentEnv }),
      detached: true,
      stdio: ["ignore", stdout, stderr],
    },
  );
  child.unref();
  fs.writeFileSync(agentPidPath, String(child.pid));
  try {
    fs.chmodSync(agentPidPath, 0o600);
  } catch {
    // best effort
  }
  console.log(
    `project-host host-agent started (pid ${child.pid}); log=${agentLogPath}`,
  );
}

export function ensureHostAgent(index = 0): void {
  const { env, dataDir, agentPidPath } = resolveEnv(index);
  const pid = fs.existsSync(agentPidPath)
    ? Number(fs.readFileSync(agentPidPath, "utf8"))
    : undefined;
  if (pid && isRunning(pid)) {
    const strayPids = matchingHostAgentPids(dataDir).filter(
      (candidate) => candidate !== pid,
    );
    const cleaned = terminatePids(strayPids, "stray project-host host-agent");
    if (cleaned.length > 0) {
      console.warn(
        `Stopped ${cleaned.length} stray project-host host-agent process(es) while preserving pid ${pid}.`,
      );
    }
    const selectedVersion = selectedVersionFromLink(
      projectHostCurrentLinkPath(env),
    );
    const runningVersion = inferProjectHostBundleVersionFromPid(pid);
    if (
      selectedVersion &&
      (!runningVersion || runningVersion !== selectedVersion)
    ) {
      console.warn(
        `project-host host-agent pid ${pid} is running version ${runningVersion ?? "unknown"} but current is ${selectedVersion}; restarting.`,
      );
      stopHostAgentProcess({ dataDir, agentPidPath });
      startHostAgent(index);
      return;
    }
    console.log(`project-host host-agent healthy (pid ${pid})`);
    return;
  }
  if (fs.existsSync(agentPidPath)) {
    console.warn(
      `project-host host-agent pid file is stale at ${agentPidPath}; recovering.`,
    );
    fs.rmSync(agentPidPath, { force: true });
  }
  const cleaned = terminatePids(
    matchingHostAgentPids(dataDir),
    "project-host host-agent",
  );
  if (cleaned.length > 0) {
    console.warn(
      `Stopped ${cleaned.length} stray project-host host-agent process(es) before restart.`,
    );
  }
  startHostAgent(index);
}

export function stopHostAgent(index = 0): void {
  const { dataDir, agentPidPath } = resolveEnv(index);
  stopHostAgentProcess({ dataDir, agentPidPath });
  stopDaemon(index);
}

export function stopDaemon(index = 0): void {
  stopDaemonWithOptions(index);
}

function stopDaemonWithOptions(index = 0, options?: StopOptions): void {
  const {
    pidPath,
    dataDir,
    projectHostPort,
    managedPersist,
    persistPidPath,
    persistHealthPort,
    sshPort,
    managedRouter,
    routerPidPath,
    routerPort,
  } = resolveEnv(index);
  if (!fs.existsSync(pidPath)) {
    const cleaned = cleanupStrayProcesses({
      dataDir,
      httpPort: projectHostPort,
      routerPort,
      persistHealthPort,
      sshPort,
      includeManagedRouter:
        !managedRouter || !options?.preserveManagedAuxiliaryDaemons,
      includeManagedPersist:
        !managedPersist || !options?.preserveManagedAuxiliaryDaemons,
      includeAcpWorkers: !options?.preserveAcpWorkers,
    });
    if (cleaned > 0) {
      console.log(`Stopped ${cleaned} stray project-host process(es).`);
      if (managedPersist && !options?.preserveManagedAuxiliaryDaemons) {
        stopManagedConatPersist({
          dataDir,
          persistPidPath,
          persistHealthPort,
        });
      }
      if (managedRouter && !options?.preserveManagedAuxiliaryDaemons) {
        stopManagedConatRouter({
          dataDir,
          routerPidPath,
          routerPort,
        });
      }
      return;
    }
    // Nothing to stop; treat as success for idempotent callers.
    console.warn(`No pid file found at ${pidPath}; nothing to stop.`);
    return;
  }
  const pid = Number(fs.readFileSync(pidPath, "utf8"));
  if (!pid || !isRunning(pid)) {
    fs.rmSync(pidPath, { force: true });
    const cleaned = cleanupStrayProcesses({
      dataDir,
      httpPort: projectHostPort,
      routerPort,
      persistHealthPort,
      sshPort,
      includeManagedRouter:
        !managedRouter || !options?.preserveManagedAuxiliaryDaemons,
      includeManagedPersist:
        !managedPersist || !options?.preserveManagedAuxiliaryDaemons,
      includeAcpWorkers: !options?.preserveAcpWorkers,
    });
    if (cleaned > 0) {
      console.log(
        `Removed stale pid file and stopped ${cleaned} stray project-host process(es).`,
      );
      if (managedPersist && !options?.preserveManagedAuxiliaryDaemons) {
        stopManagedConatPersist({
          dataDir,
          persistPidPath,
          persistHealthPort,
        });
      }
      if (managedRouter && !options?.preserveManagedAuxiliaryDaemons) {
        stopManagedConatRouter({
          dataDir,
          routerPidPath,
          routerPort,
        });
      }
      return;
    }
    console.warn(
      `No running process for pid ${pid}; removed stale ${pidPath} and treated stop as complete.`,
    );
    return;
  }
  const stopTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_TIMEOUT_MS",
    15_000,
  );
  const killTimeoutMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_KILL_TIMEOUT_MS",
    5_000,
  );
  const pollMs = getPositiveIntEnv(
    "COCALC_PROJECT_HOST_DAEMON_STOP_POLL_MS",
    100,
  );
  process.kill(pid, "SIGTERM");
  if (!waitForExit(pid, stopTimeoutMs, pollMs)) {
    process.kill(pid, "SIGKILL");
    if (!waitForExit(pid, killTimeoutMs, pollMs)) {
      throw new Error(`project-host pid ${pid} did not exit after SIGKILL`);
    }
    console.log(`Sent SIGKILL to project-host (pid ${pid}).`);
  } else {
    console.log(`Sent SIGTERM to project-host (pid ${pid}).`);
  }
  fs.rmSync(pidPath, { force: true });
  cleanupStrayProcesses({
    dataDir,
    httpPort: projectHostPort,
    routerPort,
    persistHealthPort,
    sshPort,
    includeManagedRouter:
      !managedRouter || !options?.preserveManagedAuxiliaryDaemons,
    includeManagedPersist:
      !managedPersist || !options?.preserveManagedAuxiliaryDaemons,
    includeAcpWorkers: !options?.preserveAcpWorkers,
  });
  if (managedPersist && !options?.preserveManagedAuxiliaryDaemons) {
    stopManagedConatPersist({
      dataDir,
      persistPidPath,
      persistHealthPort,
    });
  }
  if (managedRouter && !options?.preserveManagedAuxiliaryDaemons) {
    stopManagedConatRouter({
      dataDir,
      routerPidPath,
      routerPort,
    });
  }
}

export function handleDaemonCli(argv: string[]): boolean {
  const cmd = parseDaemonArgs(argv);
  if (!cmd) {
    return false;
  }
  if (cmd.action === "start") {
    startHostAgent(cmd.index);
  } else if (cmd.action === "stop") {
    stopHostAgent(cmd.index);
  } else if (cmd.action === "restart-project-host") {
    restartProjectHost(cmd.index, {
      preserveManagedAuxiliaryDaemons: true,
      preserveAcpWorkers: true,
    });
  } else {
    ensureHostAgent(cmd.index);
  }
  return true;
}

export const __test__ = {
  RUNTIME_UID_MODE_FILES,
  setReadModeFile(read: (path: string) => string | null | undefined) {
    readModeFile = read;
  },
  resetReadModeFile() {
    readModeFile = readEnvFileText;
  },
  waitForHealthCheckSync,
  archivePreviousComponentLog,
  openComponentStdio,
  PROJECT_HOST_STDIO_HISTORY_PREFIX,
  captureDirFromRootctlOutput,
  captureProcessForensics,
  checkHealthSync,
  cleanupStrayProcesses,
  daemonEnvFilePath,
  daemonLocalEnvFilePath,
  ensurePodmanHealthy,
  healthCheckUrl,
  healthFailureThreshold,
  inferProjectHostBundleVersionFromCmdline,
  inferProjectHostBundleVersionFromPid,
  isPodmanStalePauseState,
  isRunning,
  mountedFilesystemType,
  matchingAcpWorkerPids,
  matchingHostAgentPids,
  matchingProjectHostPids,
  matchingSshpiperdPids,
  parsePort,
  projectHostRuntimeRootForVersion,
  processRuntime,
  resolveSupervisedProjectHostExec,
  resetHealthFailureStreaks: () => healthFailureStreaks.clear(),
  resolveEnv,
  rootctlPath,
};
