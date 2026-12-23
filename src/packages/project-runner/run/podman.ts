/*
Runner based on podman.

DEPENDENCIES:

   sudo apt-get install rsync podman

- podman -- to run projects
- rsync - to setup the rootfs

TODO: obviously, we will very likely change things below
so that pods are subprocesses so this server can be
restarted without restarting all projects it manages.
Maybe.  Perhaps we'll have two modes.

*/

import { executePodman, mountArg } from "@cocalc/backend/podman";
import {
  existsBeneathHome,
  readFileBeneathHome,
  writeFileBeneathHome,
} from "@cocalc/backend/files/beneath-home";
import {
  DEFAULT_PROJECT_TOOLS,
  PROJECT_BUNDLE_MOUNT_POINT,
  PROJECT_BUNDLES_MOUNT_POINT,
  COCALC_LIB,
  COCALC_RUNTIME_LIB,
  projectBundleBinPathPrefix,
  nodePath,
} from "./mounts";
import { isValidUUID } from "@cocalc/util/misc";
import {
  SHARED_BROWSER_APP_ID,
  SHARED_BROWSER_RUN_DIR,
  sharedBrowserContainerName,
} from "@cocalc/util/shared-browser";
import { ensureConfFilesExists, setupDataPath, writeSecretToken } from "./util";
import { DEFAULT_PROJECT_PROXY_PORT, getEnvironment } from "./env";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  realpath,
  writeFile,
  chmod,
  copyFile,
  mkdtemp,
  rename,
  access,
  lstat,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { getCoCalcMounts, COCALC_SRC } from "./mounts";
import { fileServerClient, setQuota } from "./filesystem";
import { type RestoreMode } from "@cocalc/conat/files/file-server";
import { basename, join, relative, isAbsolute } from "node:path";
import {
  detachLeftovers as detachRootfsLeftovers,
  heldLeases as heldRootfsLeases,
  retainLease as retainRootfsLease,
  mount as mountRootFs,
  unmount as unmountRootFs,
  unmountAll as unmountAllRootFs,
} from "./rootfs";
import { assertStopNotLate } from "@cocalc/conat/project/runner/run";
import { type ProjectState } from "@cocalc/conat/project/runner/state";
import { type Configuration } from "@cocalc/conat/project/runner/types";
import { DEFAULT_PROJECT_IMAGE } from "@cocalc/util/db-schema/defaults";
import {
  podmanLimits,
  projectCgroupLimitsFromPodmanArgs,
  withoutPodmanCgroupLimits,
  type ProjectCgroupLimits,
} from "./limits";
import { executeCode } from "@cocalc/backend/execute-code";
import {
  getConmonContainerProcessLists,
  getConmonContainerProcesses,
} from "@cocalc/backend/podman/conmon";
import { configuredContainerRuntimeCurrent } from "@cocalc/backend/podman/env";
import {
  type LocalPathFunction,
  type SshServersFunction,
} from "@cocalc/conat/project/runner/types";
import {
  INTERNAL_SSH_CONFIG,
  SSHD_CONFIG,
  SSH_IDENTITY_FILE,
  START_PROJECT_SSH,
} from "@cocalc/conat/project/runner/constants";
import { lroProgress } from "@cocalc/conat/lro/progress";
import getLogger from "@cocalc/backend/logger";
import { writeStartupScripts } from "./startup-scripts";
import { podman } from "@cocalc/backend/podman";
import getPort from "@cocalc/backend/get-port";
import {
  DEFAULT_PROJECT_RUNTIME_GID,
  DEFAULT_PROJECT_RUNTIME_HOME,
  DEFAULT_PROJECT_RUNTIME_UID,
} from "@cocalc/util/project-runtime";
import { PROJECT_STARTUP_SCRIPT_PATH } from "@cocalc/util/project-startup-script";
import { getConatClient } from "./conat-client";
import {
  normalizeProjectSecretName,
  PROJECT_SECRETS_MOUNT_PATH,
} from "@cocalc/util/project-secrets";
import { tmpdir } from "node:os";
import { resolveSharedScratchMount } from "./shared-scratch";
import {
  gcProjectViews,
  hardenProjectDataRoot,
  mountedProjectViewKinds,
  mountProjectView,
  noteRuntimeUidModeStatus,
  projectHasViews,
  projectViewCurrent,
  projectViewPath,
  projectViewSource,
  PROJECT_VIEW_ROOT,
  readMountinfo,
  runtimeIdentityForStart,
  umountProjectViews,
  viewSourceMountFailures,
  type ProjectViewKind,
} from "./runtime-host";
import { checkDaemonStateAfterSeparateStart } from "./runtime-hardening";
import {
  keepIdUsernsArgs,
  parseIdMap,
  type MapExtent,
  type RuntimeIdentity,
} from "./runtime-identity";
import {
  hostRuntimeUidMode,
  policyRuntimeArgs,
  projectLaunchPolicy,
} from "./podman-launch";
import {
  checkStartedRuntime,
  noteKeepIdRuntime,
  OciRuntimeUnavailableError,
  ociRuntimeQuarantined,
  readProcSnapshot,
  REAL_POST_START_DEPS,
  requireOciRuntimeForStart,
  verifyStartedRuntime,
  type LastStart,
} from "./oci-runtime";
import { mintPodmanLauncher } from "@cocalc/backend/podman/launcher-mint";
import { scheduleRuntimeUidCheck } from "./runtime-uid-monitor";
import { projectPoolCgroupPath } from "./project-pool-cgroup";
import { projectSeccompProfilePath } from "./project-seccomp";

export { resolveSharedScratchMount } from "./shared-scratch";

const logger = getLogger("project-runner:podman");
// Restores can be large; allow the RPC to stay open while rustic runs.
const RESTORE_RPC_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const STOP_RM_TIMEOUT_S = 10;
const STOP_RM_PODMAN_TERM_S = 5;
const STOP_INSPECT_TIMEOUT_S = 10;
const STOP_FORCE_KILL_SETTLE_MS = 250;
const START_RUNNING_CHECK_TIMEOUT_MS = 5000;
const START_RUNNING_CHECK_INTERVAL_MS = 250;
// Without a bound, a hung `podman inspect` holds project start for podman's
// 30 minute default. One deadline covers the whole running check (and stays
// under the 90 s synthetic probe); generous, since podman is slow while many
// containers (re)start at once, e.g. after a project-host rollout.
const START_INSPECT_DEADLINE_MS = 60_000;
const START_FAILURE_LOG_LINES = 80;
const START_FAILURE_DETAIL_MAX_BYTES = 12_000;
const VERIFY_PROJECT_POOL_TIMEOUT_S = 10;
const VERIFY_PROJECT_IO_TIMEOUT_S = 10;
const ATTACH_PROJECT_CGROUP_TIMEOUT_S = 10;
// Above the helper's own worst cases, so a slow but successful helper is not
// reported as a failure: finalization waits up to 15 s for the host cgroup
// lock before activating job admission, and cleanup waits up to 5 s for it,
// then 2 s for the startup leaf and 10 s for the job scopes to empty.
const FINALIZE_PROJECT_RUNTIME_TIMEOUT_S = 30;
const CLEANUP_PROJECT_CGROUP_TIMEOUT_S = 30;
const CLEANUP_PROJECT_CGROUP_RETRY_DELAY_MS = 1000;
// The managed-job helper's only stderr line on any failure; when finalization
// fails with it, job admission refused to open for this project.
const MANAGED_JOB_CONTAINMENT_ERROR =
  "Managed job containment unavailable or cleanup unconfirmed";
const RECONCILE_PROJECT_NETWORK_TIMEOUT_S = 30;
const PROJECT_STARTUP_CPU_WEIGHT = "10000";
const PROJECT_STARTUP_IO_WEIGHT = "10000";
const PROJECT_LEAF_POOL_HEADROOM_BYTES = 2 * 1024 * 1024 * 1024;
const MIN_PROJECT_LEAF_MEMORY_MAX_BYTES = 512 * 1024 * 1024;
// Enters the project's cgroup, then execs podman. The host's cgroup lock can be
// held for a moment by a project start, a cleanup or an I/O reconcile; the
// helper then refuses with project-cgroup-lock-timeout after waiting
// PROJECT_EXEC_CGROUP_LOCK_WAIT_S, and the launcher tries again. A refusal
// followed by a successful retry leaves no stderr. Any other refusal, and its
// exit status, pass through unchanged. ($$ is this shell, also inside $(...):
// the process that becomes podman.)
//
// The whole wait is bounded by PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS, which must
// stay below every caller's own exec timeout (the Claude checks kill theirs at
// 15 s, ACP requests time out at 30 s), so a host that stays busy is reported
// as busy instead of as the caller's timeout.

/** The storage helper's PROJECT_EXEC_CGROUP_LOCK_WAIT_SECONDS (a test keeps them equal). */
export const PROJECT_EXEC_CGROUP_LOCK_WAIT_S = 3;
export const PROJECT_POOL_LAUNCHER_ATTEMPTS = 3;
export const PROJECT_POOL_LAUNCHER_RETRY_DELAY_S = 1;
/** Longest time before the launcher reports a busy host (sudo overhead aside). */
export const PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS =
  1000 *
  (PROJECT_POOL_LAUNCHER_ATTEMPTS * PROJECT_EXEC_CGROUP_LOCK_WAIT_S +
    (PROJECT_POOL_LAUNCHER_ATTEMPTS - 1) * PROJECT_POOL_LAUNCHER_RETRY_DELAY_S);

export const PROJECT_POOL_LAUNCHER_SCRIPT = `set -euo pipefail
for attempt in $(seq 1 ${PROJECT_POOL_LAUNCHER_ATTEMPTS}); do
  rc=0
  err="$(sudo -n /usr/local/sbin/cocalc-runtime-storage enter-project-cgroup "$1" "$$" 2>&1 >/dev/null)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    [ -z "$err" ] || printf '%s\\n' "$err" >&2
    break
  fi
  case "$err" in
    *"code=project-cgroup-lock-timeout "*)
      if [ "$attempt" -lt ${PROJECT_POOL_LAUNCHER_ATTEMPTS} ]; then
        sleep ${PROJECT_POOL_LAUNCHER_RETRY_DELAY_S}
        continue
      fi ;;
  esac
  printf '%s\\n' "$err" >&2
  exit "$rc"
done
shift
exec podman "$@"`;
const PROJECT_STARTUP_LAUNCHER_SCRIPT = `set -euo pipefail
sudo -n /usr/local/sbin/cocalc-runtime-storage prepare-project-startup-cgroup "$1" "$$"
shift
exec /usr/bin/ionice -c 2 -n 0 podman "$@"`;
const PROJECT_CGROUP_LAUNCHER_SCRIPT = `set -euo pipefail
sudo -n /usr/local/sbin/cocalc-runtime-storage prepare-project-startup-runtime-cgroup "$1" "$$" "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" "\${10}" "\${11}" "\${12}"
shift 12
exec /usr/bin/ionice -c 2 -n 0 podman "$@"`;
const DEFAULT_PROJECT_SCRIPT = join(
  COCALC_SRC,
  "packages/project/bin/cocalc-project.js",
);
const PROJECT_BUNDLE_ENTRY_CANDIDATES = [
  ["bundle", "index.js"],
  // Legacy layout: bundle/bundle/index.js from older tarball structure.
  ["bundle", "bundle", "index.js"],
] as const;
const DEFAULT_PROJECT_BUNDLES_ROOT = "/opt/cocalc/project-bundles";
const PUBLISHED_NODE_RUNTIME_COMPAT_LIBS_ROOT = "/opt/cocalc/runtime-libs";
const DEFAULT_NODE_RUNTIME_COMPAT_LIBS_ROOT = join(
  tmpdir(),
  "cocalc-node-runtime-libs",
);
const HOST_LIBATOMIC_CANDIDATES = [
  "/lib/x86_64-linux-gnu/libatomic.so.1",
  "/usr/lib/x86_64-linux-gnu/libatomic.so.1",
  "/lib/aarch64-linux-gnu/libatomic.so.1",
  "/usr/lib/aarch64-linux-gnu/libatomic.so.1",
  "/lib64/libatomic.so.1",
  "/usr/lib64/libatomic.so.1",
];
export const PROJECT_SECRETS_HOST_ROOT = join(
  tmpdir(),
  "cocalc-project-secrets",
);

const projectLifecycleTails = new Map<string, Promise<void>>();

/** Whether a start, stop or other step of this project's container is running
 * or waiting in this process. */
export function projectLifecycleBusy(project_id: string): boolean {
  return projectLifecycleTails.has(project_id);
}

async function withProjectLifecycleLock<T>(
  project_id: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = projectLifecycleTails.get(project_id) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  projectLifecycleTails.set(project_id, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (projectLifecycleTails.get(project_id) === tail) {
      projectLifecycleTails.delete(project_id);
    }
  }
}

// if computing status of a project shows pod is
// somehow messed up, this will cleanly kill it.  It's
// very good right now to have this on, since otherwise
// restart, etc., would be impossible. But it is annoying
// when debugging.
const STOP_ON_STATUS_ERROR = false;

// projects we are definitely starting right now
export const starting = new Set<string>();

export function projectSecretsHostPath(project_id: string): string {
  return join(PROJECT_SECRETS_HOST_ROOT, project_id);
}

// Shared with the project's browser containers (see
// project-host/shared-browser-containers.ts): a fresh directory each start.
export const PROJECT_BROWSER_RUN_HOST_ROOT = join(
  tmpdir(),
  "cocalc-browser-run",
);

export function projectBrowserRunHostPath(project_id: string): string {
  if (!isValidUUID(project_id)) throw Error("invalid project id");
  return join(PROJECT_BROWSER_RUN_HOST_ROOT, project_id);
}

async function prepareProjectBrowserRunHostPath(
  project_id: string,
  // its view is mounted (shared with a running sandbox): empty the dir the
  // view shows instead of making a new one
  { inPlace = false }: { inPlace?: boolean } = {},
): Promise<string> {
  const path = projectBrowserRunHostPath(project_id);
  if (inPlace) {
    await emptyDirInPlace(path);
    return path;
  }
  await mkdir(PROJECT_BROWSER_RUN_HOST_ROOT, { recursive: true, mode: 0o711 });
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { mode: 0o700 });
  return path;
}

/**
 * Remove everything in the directory path (a daemon-owned runtime dir, never
 * a symlink), keeping the directory itself: a view mounted from it keeps
 * showing it. rm never follows a symlink it removes.
 */
export async function emptyDirInPlace(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw Error(`${path} is not a directory`);
  }
  for (const name of await readdir(path)) {
    await rm(join(path, name), { recursive: true, force: true });
  }
  await chmod(path, 0o700);
}

async function cleanupProjectBrowserRunHostPath(project_id: string) {
  await rm(projectBrowserRunHostPath(project_id), {
    recursive: true,
    force: true,
  });
}

/**
 * Stop the project's browser containers (they use its rootfs and network).
 * Resolves with the names Podman still lists afterwards (none: all gone), or
 * undefined when it can't tell.
 */
export async function stopProjectBrowserContainers(
  project_id: string,
): Promise<string[] | undefined> {
  const prefix = sharedBrowserContainerName(project_id, SHARED_BROWSER_APP_ID);
  const list = async (): Promise<string[]> => {
    const { stdout } = await podman(
      ["ps", "-a", "--format", "{{.Names}}", "--filter", `name=^${prefix}`],
      { timeout: 30 },
    );
    return `${stdout ?? ""}`
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name === prefix || name.startsWith(`${prefix}-`));
  };
  let names: string[] = [];
  try {
    names = await list();
  } catch (err) {
    logger.warn("stop: listing browser containers failed", {
      project_id,
      err: `${err}`,
    });
    return undefined;
  }
  if (names.length === 0) return [];
  for (const name of names)
    await podman(["rm", "-f", "-t", "5", name], { timeout: 30 }).catch((err) =>
      logger.warn("stop: removing browser container failed", {
        project_id,
        name,
        err: `${err}`,
      }),
    );
  try {
    return await list();
  } catch (err) {
    logger.warn("stop: listing browser containers failed", {
      project_id,
      err: `${err}`,
    });
    return undefined;
  }
}

export async function cleanupProjectSecretsHostPath(
  project_id: string,
): Promise<void> {
  await rm(projectSecretsHostPath(project_id), {
    recursive: true,
    force: true,
  });
}

export async function cleanupStaleProjectSecretsHostPaths(): Promise<void> {
  let activeProjectIds: Set<string>;
  try {
    activeProjectIds = new Set(await getAll());
  } catch (err) {
    logger.warn("project secrets startup cleanup skipped", { err: `${err}` });
    return;
  }

  const entries = await readdir(PROJECT_SECRETS_HOST_ROOT, {
    withFileTypes: true,
  }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const staleTempDir = entry.name.startsWith(".tmp-");
    const staleProjectDir =
      isValidUUID(entry.name) && !activeProjectIds.has(entry.name);
    if (!staleTempDir && !staleProjectDir) continue;
    await rm(join(PROJECT_SECRETS_HOST_ROOT, entry.name), {
      recursive: true,
      force: true,
    });
  }
}

type PodmanProjectContainer = {
  name: string;
  state: string;
};

type PodmanMount = {
  Source?: string;
  Destination?: string;
};

function parseProjectContainerRows(stdout?: string): PodmanProjectContainer[] {
  const containers: PodmanProjectContainer[] = [];
  for (const line of `${stdout ?? ""}`.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [name, state = ""] = trimmed.split("|", 2);
    const projectMatch = name?.match(/^project-([0-9a-fA-F-]{36})$/);
    if (!projectMatch) continue;
    containers.push({ name, state: state.toLowerCase() });
  }
  return containers;
}

function hasRuntimeProjectSecretsMount(mounts: PodmanMount[]): boolean {
  // the secrets dir itself (keep-id) or its idmapped view (separate)
  const roots = [`${PROJECT_SECRETS_HOST_ROOT}/`, `${PROJECT_VIEW_ROOT}/`];
  return mounts.some((mount) => {
    const source = mount.Source;
    return (
      typeof source === "string" &&
      roots.some((root) => source.startsWith(root)) &&
      mount.Destination === PROJECT_SECRETS_MOUNT_PATH
    );
  });
}

/** At daemon start: views of projects that aren't running go away. */
export async function cleanupStaleProjectViews(): Promise<void> {
  try {
    const { stdout } = await podman([
      "ps",
      "--filter",
      "label=role=project",
      "--format",
      "{{.Names}}|{{.State}}",
    ]);
    const running: string[] = [];
    for (const { name, state } of parseProjectContainerRows(stdout)) {
      const project_id = name.replace(/^project-/, "");
      if (state === "running" && isValidUUID(project_id)) {
        running.push(project_id);
      }
    }
    await gcProjectViews(running);
  } catch (err) {
    logger.warn("project view cleanup skipped", { err: `${err}` });
  }
}

export async function cleanupStaleProjectContainers(): Promise<void> {
  let stdout = "";
  try {
    ({ stdout } = await podman([
      "ps",
      "-a",
      "--filter",
      "label=role=project",
      "--format",
      "{{.Names}}|{{.State}}",
    ]));
  } catch (err) {
    logger.warn("project container startup cleanup skipped", { err: `${err}` });
    return;
  }

  for (const { name, state } of parseProjectContainerRows(stdout)) {
    if (state === "running") continue;
    let mounts: PodmanMount[];
    try {
      const inspected = await podman([
        "inspect",
        "--format",
        "{{json .Mounts}}",
        name,
      ]);
      mounts = JSON.parse(`${inspected.stdout ?? "[]"}`);
    } catch (err) {
      logger.debug("stale project container inspect failed", {
        name,
        err: `${err}`,
      });
      continue;
    }
    if (!hasRuntimeProjectSecretsMount(mounts)) continue;
    logger.warn(
      "removing non-running project container with runtime-only secret mount",
      { name, state },
    );
    try {
      await podman(["rm", "-f", "-t", "0", name], { timeout: 10 });
    } catch (err) {
      if (!isLikelyMissingContainerError(err)) {
        logger.warn("failed to remove stale project container", {
          name,
          state,
          err: `${err}`,
        });
      }
    }
  }
}

export async function writeProjectSecretsHostPath({
  project_id,
  secrets,
  inPlace = false,
}: {
  project_id: string;
  secrets?: Record<string, string>;
  // its view is mounted (shared with a running sandbox): fill the dir the
  // view shows instead of replacing it
  inPlace?: boolean;
}): Promise<string> {
  const path = projectSecretsHostPath(project_id);
  await mkdir(PROJECT_SECRETS_HOST_ROOT, { recursive: true, mode: 0o700 });
  await chmod(PROJECT_SECRETS_HOST_ROOT, 0o700);
  if (inPlace) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("project secrets runtime path is unavailable");
    }
    await syncProjectSecretsInPlace(path, secrets ?? {});
    return path;
  }
  const tmpPath = await mkdtemp(join(PROJECT_SECRETS_HOST_ROOT, ".tmp-"));
  try {
    await chmod(tmpPath, 0o700);
    for (const [rawName, value] of Object.entries(secrets ?? {})) {
      const name = normalizeProjectSecretName(rawName);
      const file = join(tmpPath, name);
      await writeFile(file, value, { mode: 0o400 });
      await chmod(file, 0o400);
    }
    await cleanupProjectSecretsHostPath(project_id);
    await rename(tmpPath, path);
  } catch (err) {
    await rm(tmpPath, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  await chmod(path, 0o700);
  return path;
}

export async function refreshProjectSecretsHostPath({
  project_id,
  secrets,
}: {
  project_id: string;
  secrets: Record<string, string>;
}): Promise<"updated_live" | "cached_for_next_start"> {
  if (!isValidUUID(project_id)) {
    throw new Error("invalid project id for project secrets refresh");
  }
  return await withProjectLifecycleLock(project_id, async () => {
    if ((await state(project_id, true)) !== "running") {
      return "cached_for_next_start";
    }
    const path = projectSecretsHostPath(project_id);
    const pathInfo = await lstat(path).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    });
    if (!pathInfo?.isDirectory() || pathInfo.isSymbolicLink()) {
      throw new Error("running project secrets runtime path is unavailable");
    }
    const inspected = await podman([
      "inspect",
      "--format",
      "{{json .Mounts}}",
      projectContainerName(project_id),
    ]);
    const mounts = JSON.parse(`${inspected.stdout ?? "[]"}`) as PodmanMount[];
    // The container mounts the secrets dir itself, or (separate runtime
    // uid) the helper's view of it, which the helper pins to that dir.
    const expectedSources = [
      await realpath(path),
      projectViewPath(project_id, "secrets"),
    ];
    const mounted = mounts.find(
      ({ Destination }) => Destination === PROJECT_SECRETS_MOUNT_PATH,
    );
    if (
      !mounted?.Source ||
      !expectedSources.includes(await realpath(mounted.Source).catch(() => ""))
    ) {
      throw new Error("running project secrets mount identity mismatch");
    }

    await syncProjectSecretsInPlace(path, secrets);
    return "updated_live";
  });
}

// Make the secrets dir at path hold exactly secrets, keeping the dir itself
// (a running container, or a view, shows that dir).
async function syncProjectSecretsInPlace(
  path: string,
  secrets: Record<string, string>,
): Promise<void> {
  const staging = await mkdtemp(join(PROJECT_SECRETS_HOST_ROOT, ".sync-"));
  try {
    await chmod(staging, 0o700);
    const normalized = new Map<string, string>();
    for (const [rawName, value] of Object.entries(secrets)) {
      const name = normalizeProjectSecretName(rawName);
      normalized.set(name, value);
      const file = join(staging, name);
      await writeFile(file, value, { mode: 0o400, flag: "wx" });
      await chmod(file, 0o400);
    }
    for (const name of [...normalized.keys()].sort()) {
      await rename(join(staging, name), join(path, name));
      await chmod(join(path, name), 0o400);
    }
    const keep = new Set(normalized.keys());
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = normalizeProjectSecretName(entry.name);
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("unexpected entry in project secrets runtime path");
      }
      if (!keep.has(name)) {
        await rm(join(path, name), { force: true });
      }
    }
    await chmod(path, 0o700);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export function redactConfigurationForLog(
  config: Configuration,
): Configuration {
  return {
    ...config,
    secret: config.secret == null ? config.secret : "[redacted]",
    secrets:
      config.secrets == null
        ? config.secrets
        : Object.fromEntries(
            Object.keys(config.secrets).map((name) => [name, "[redacted]"]),
          ),
  };
}

type ProgressEvent = {
  type: string;
  progress?: number;
  min?: number;
  max?: number;
  error?: unknown;
  desc?: string;
  elapsed?: number;
  speed?: string;
  eta?: number;
};

function reportProgress({
  project_id,
  op_id,
  event,
}: {
  project_id: string;
  op_id?: string;
  event: ProgressEvent;
}) {
  void lroProgress({
    project_id,
    op_id,
    client: getConatClient(),
    phase: event.type,
    message: event.desc,
    progress: event.progress,
    min: event.min,
    max: event.max,
    error: event.error,
    elapsed: event.elapsed,
    speed: event.speed,
    eta: event.eta,
  });
}

function formatKeys(keys?: string): string | undefined {
  if (!keys) return;
  const trimmed = keys.trim();
  if (!trimmed) return;
  return trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`;
}

function createPhaseTimingRecorder() {
  const phase_timings_ms: Record<string, number> = {};
  return {
    phase_timings_ms,
    async measure<T>(phase: string, fn: () => Promise<T>): Promise<T> {
      const started = Date.now();
      try {
        return await fn();
      } finally {
        phase_timings_ms[phase] = Date.now() - started;
      }
    },
  };
}

async function maybeRestoreFromBackup({
  project_id,
  home,
  restore,
  restore_backup_id,
  lro_op_id,
}: {
  project_id: string;
  home: string;
  restore?: RestoreMode;
  restore_backup_id?: string;
  lro_op_id?: string;
}): Promise<void> {
  const explicitBackupId = `${restore_backup_id ?? ""}`.trim();
  const effectiveRestore: RestoreMode | undefined = explicitBackupId
    ? "required"
    : restore;
  if (!effectiveRestore || effectiveRestore === "none") return;
  const fs = fileServerClient({ timeout: RESTORE_RPC_TIMEOUT_MS });
  const handle = await fs.beginRestoreStaging({
    project_id,
    home,
    restore: effectiveRestore,
  });
  if (!handle) return;

  let cleanupStaging = false;
  let stage = "begin";
  const report = (event: ProgressEvent) =>
    reportProgress({ project_id, op_id: lro_op_id, event });
  try {
    let backupId = explicitBackupId;
    if (!backupId) {
      stage = "list-backups";
      report({
        type: "start-project",
        progress: 8,
        desc: "checking backups...",
      });

      const backups = await fs.getBackups({ project_id, for_restore: true });
      if (!backups.length) {
        cleanupStaging = true;
        if (effectiveRestore === "required") {
          throw Error("no backups available for restore");
        }
        report({
          type: "start-project",
          progress: 10,
          desc: "no backups found; continuing",
        });
        return;
      }

      const latest = backups.reduce((best, current) =>
        new Date(current.time).getTime() > new Date(best.time).getTime()
          ? current
          : best,
      );
      backupId = latest.id;
    }
    report({
      type: "start-project",
      progress: 12,
      desc: "restoring from backup...",
    });

    stage = "ensure-staging";
    await fs.ensureRestoreStaging({ handle });
    stage = "restore-backup";
    await fs.restoreBackup({
      project_id,
      id: backupId,
      dest: handle.stagingPath,
      lro: lro_op_id
        ? { op_id: lro_op_id, scope_type: "project", scope_id: project_id }
        : undefined,
    });
    stage = "finalize-staging";
    await fs.finalizeRestoreStaging({ handle });

    report({
      type: "start-project",
      progress: 18,
      desc: "restore complete",
    });
  } catch (err) {
    report({
      type: "start-project",
      progress: 18,
      desc: "restore failed",
    });
    logger.warn("start: restore from backup failed", {
      project_id,
      stage,
      err: `${err}`,
    });
    throw err;
  } finally {
    await fs.releaseRestoreStaging({ handle, cleanupStaging }).catch(() => {});
  }
}

// Every path is relative to the project home and goes through beneath-home,
// so a symlink the project user planted (say ~/.ssh/.cocalc pointing at the
// host service account's ~/.ssh) fails the write instead of redirecting it.
export async function writeSshAuthorizedKeys({
  home,
  sshProxyPublicKey,
  authorizedKeys,
}: {
  home: string;
  sshProxyPublicKey?: string;
  authorizedKeys?: string;
}) {
  const proxyKeys = formatKeys(sshProxyPublicKey);
  if (proxyKeys) {
    writeFileBeneathHome(home, join(SSHD_CONFIG, "authorized_keys"), proxyKeys);
    syncSshProxyKeyForDropbear({
      home,
      path: join(".ssh", "authorized_keys"),
      key: proxyKeys,
    });
  }

  // Managed keys are written so sshpiperd can quickly assemble the full
  // allowed list (account/project keys plus ~/.ssh/authorized_keys) when
  // routing ssh to the project. An empty list empties an existing file, so a
  // removed last key does not survive there.
  const masterKeys = formatKeys(authorizedKeys);
  const managedAuthPath = join(INTERNAL_SSH_CONFIG, "authorized_keys");
  if (masterKeys || existsBeneathHome(home, managedAuthPath)) {
    writeFileBeneathHome(home, managedAuthPath, masterKeys ?? "");
  }
}

const SSH_PROXY_KEY_MARKER = "# Added by CoCalc project-host SSH proxy";

function normalizeAuthorizedKeyLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function syncSshProxyKeyForDropbear({
  home,
  path,
  key,
}: {
  home: string;
  path: string;
  key: string;
}) {
  const desired = normalizeAuthorizedKeyLine(key);
  if (!desired) return;
  const text = readFileBeneathHome(home, path) ?? "";

  const lines = text.length > 0 ? text.split(/\r?\n/) : [];
  const next: string[] = [];
  let hasDesired = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (normalizeAuthorizedKeyLine(line) === SSH_PROXY_KEY_MARKER) {
      i += 1;
      continue;
    }
    if (normalizeAuthorizedKeyLine(line) === desired) {
      hasDesired = true;
    }
    next.push(line);
  }

  if (!hasDesired) {
    if (
      next.length > 0 &&
      normalizeAuthorizedKeyLine(next[next.length - 1]) !== ""
    ) {
      next.push("");
    }
    next.push(SSH_PROXY_KEY_MARKER, desired);
  }

  let output = next.join("\n");
  if (!output.endsWith("\n")) {
    output += "\n";
  }
  writeFileBeneathHome(home, path, output);
}

function projectContainerName(project_id) {
  return `project-${project_id}`;
}

export function projectPoolPodmanLauncher(project_id: string) {
  if (!isValidUUID(project_id)) {
    throw Error("project pool launcher: project_id must be valid");
  }
  return mintPodmanLauncher("bash", [
    "-c",
    PROJECT_POOL_LAUNCHER_SCRIPT,
    "cocalc-project-podman",
    project_id,
  ]);
}

/**
 * The project pool launcher under the host's AppArmor "podman" profile
 * (aa-exec), for the shared browser, whose Chromium sandbox needs a user
 * namespace (see shared-browser-containers.ts).
 */
export function projectPoolPodmanLauncherUnderAppArmor(project_id: string) {
  const pool = projectPoolPodmanLauncher(project_id);
  return mintPodmanLauncher("aa-exec", [
    "-p",
    "podman",
    "--",
    pool.command,
    ...pool.argsPrefix,
  ]);
}

function projectCgroupPodmanLauncher(
  project_id: string,
  limits: ProjectCgroupLimits,
) {
  return mintPodmanLauncher("bash", [
    "-c",
    PROJECT_CGROUP_LAUNCHER_SCRIPT,
    "cocalc-project-podman",
    project_id,
    limits.memory_max,
    limits.memory_high,
    limits.memory_low,
    limits.memory_swap_max,
    limits.pids_max,
    limits.cpu_max_quota,
    limits.cpu_max_period,
    limits.cpu_weight,
    limits.io_weight,
    limits.io_class,
    PROJECT_STARTUP_IO_WEIGHT,
  ]);
}

export function projectStartupPodmanLauncher(project_id: string) {
  return mintPodmanLauncher("bash", [
    "-c",
    PROJECT_STARTUP_LAUNCHER_SCRIPT,
    "cocalc-project-podman-create",
    project_id,
  ]);
}

export async function verifyProjectContainerInPool({
  project_id,
  name,
}: {
  project_id: string;
  name: string;
}): Promise<void> {
  const { stdout } = await podman([
    "inspect",
    "--format",
    "{{.State.Pid}}",
    name,
  ]);
  const pid = Number(`${stdout ?? ""}`.trim());
  if (!Number.isInteger(pid) || pid <= 1) {
    throw Error(`unable to inspect init pid for ${name}`);
  }
  const result = await executeCode({
    command: "sudo",
    args: [
      "-n",
      "/usr/local/sbin/cocalc-runtime-storage",
      "verify-project-pool",
      project_id,
      `${pid}`,
    ],
    timeout: VERIFY_PROJECT_POOL_TIMEOUT_S,
    err_on_exit: false,
  });
  if (result.exit_code != null && result.exit_code !== 0) {
    throw Error(
      `project container ${name} escaped project cgroup containment: ${result.stderr || result.stdout || `verification exited ${result.exit_code}`}`,
    );
  }
}

async function containerExists(name: string): Promise<boolean> {
  try {
    await podman(["container", "exists", name]);
    return true;
  } catch {
    return (await getConmonContainer(name)) != null;
  }
}

async function getConmonContainer(name: string) {
  return (await getConmonContainerProcesses()).get(name);
}

async function getConmonContainers(name: string) {
  return (await getConmonContainerProcessLists()).get(name) ?? [];
}

async function hasLiveConmonContainer(name: string): Promise<boolean> {
  return (await getConmonContainers(name)).length > 0;
}

async function podmanReportsRunningContainer(name: string): Promise<boolean> {
  try {
    const { stdout } = await podman([
      "ps",
      "--filter",
      `name=${name}`,
      "--filter",
      "label=role=project",
      "--format",
      "{{.Names}} {{.State}}",
    ]);
    for (const line of `${stdout ?? ""}`.split("\n")) {
      const [containerName, containerState] = line.trim().split(/\s+/, 2);
      if (containerName === name && containerState?.trim() === "running") {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isLikelyTimeoutError(err: unknown): boolean {
  const text = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  return (
    text.includes("timed out") ||
    text.includes("timeout") ||
    text.includes("killed command")
  );
}

function isLikelyMissingContainerError(err: unknown): boolean {
  const text = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  return (
    text.includes("no such container") ||
    text.includes("no such object") ||
    text.includes("does not exist") ||
    text.includes("unable to find")
  );
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type StartedContainerRuntime = {
  init_pid: number;
  conmon_pid: number;
  sandbox_path?: string;
  // what Podman's database records (an observation, not evidence)
  oci_runtime?: string;
};

async function inspectStartedContainerRuntime(
  name: string,
  timeoutS: number,
): Promise<StartedContainerRuntime | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await podman(
      [
        "inspect",
        "--format",
        "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}|{{.NetworkSettings.SandboxKey}}|{{.OCIRuntime}}",
        name,
      ],
      { timeout: timeoutS },
    ));
  } catch {
    return undefined;
  }
  const [
    running,
    initPidText,
    conmonPidText,
    sandboxPath = "",
    ociRuntime = "",
  ] = `${stdout ?? ""}`.trim().split("|", 5);
  if (running !== "true") return undefined;
  const initPid = Number(initPidText);
  const conmonPid = Number(conmonPidText);
  if (
    !Number.isInteger(initPid) ||
    initPid <= 1 ||
    !Number.isInteger(conmonPid) ||
    conmonPid <= 1
  ) {
    throw Error(
      `invalid runtime pids for ${name}: init=${initPidText || "missing"}, conmon=${conmonPidText || "missing"}`,
    );
  }
  return {
    init_pid: initPid,
    conmon_pid: conmonPid,
    ...(sandboxPath ? { sandbox_path: sandboxPath } : {}),
    ...(ociRuntime ? { oci_runtime: ociRuntime } : {}),
  };
}

// timedOut: podman did not answer in time, so the container's state is unknown
// (as opposed to a container that is known not to be running).
async function waitForStartedContainer(
  name: string,
): Promise<{ runtime?: StartedContainerRuntime; timedOut?: boolean }> {
  const start = Date.now();
  const deadline = start + START_INSPECT_DEADLINE_MS;
  const inspect = async () => {
    const remainingS = Math.floor((deadline - Date.now()) / 1000);
    if (remainingS < 1) return undefined;
    return await inspectStartedContainerRuntime(name, remainingS);
  };
  while (Date.now() - start < START_RUNNING_CHECK_TIMEOUT_MS) {
    const runtime = await inspect();
    if (runtime) return { runtime };
    if (Date.now() >= deadline - 1000) return { timedOut: true };
    if (!(await hasLiveConmonContainer(name))) {
      return {};
    }
    await wait(START_RUNNING_CHECK_INTERVAL_MS);
  }
  const runtime = await inspect();
  if (runtime) return { runtime };
  return { timedOut: Date.now() >= deadline - 1000 };
}

function truncateStartFailureDetail(text: string): string {
  if (text.length <= START_FAILURE_DETAIL_MAX_BYTES) return text;
  return `${text.slice(0, START_FAILURE_DETAIL_MAX_BYTES)}\n... truncated ...`;
}

async function collectStartFailureDetail(name: string): Promise<string> {
  const detail: string[] = [];
  try {
    const { stdout } = await podman(
      ["inspect", "--format", "{{json .State}}", name],
      { timeout: 10 },
    );
    const state = `${stdout ?? ""}`.trim();
    if (state) {
      detail.push(`podman inspect state: ${state}`);
    }
  } catch (err) {
    if (!isLikelyMissingContainerError(err)) {
      detail.push(`podman inspect failed: ${err}`);
    }
  }

  try {
    const { stdout } = await podman(
      ["inspect", "--format", "{{json .}}", name],
      { timeout: 10 },
    );
    const inspected = JSON.parse(`${stdout ?? "{}"}`);
    const config = inspected?.Config ?? {};
    const hostConfig = inspected?.HostConfig ?? {};
    const env = Array.isArray(config.Env)
      ? config.Env.filter((value) =>
          /^(COCALC_PROJECT|COCALC_ROOT|DATA=|TMPDIR=|PATH=|NODE_PATH=)/.test(
            `${value}`,
          ),
        )
      : undefined;
    const commandDetail = {
      Path: inspected?.Path,
      Args: inspected?.Args,
      Entrypoint: config.Entrypoint,
      Cmd: config.Cmd,
      Env: env,
      Mounts: inspected?.Mounts,
      HostConfigMounts: hostConfig.Mounts,
    };
    detail.push(
      `podman inspect command: ${JSON.stringify(commandDetail, null, 2)}`,
    );
  } catch (err) {
    if (!isLikelyMissingContainerError(err)) {
      detail.push(`podman inspect command failed: ${err}`);
    }
  }

  try {
    const { stdout, stderr } = await podman(
      ["logs", "--tail", `${START_FAILURE_LOG_LINES}`, name],
      { timeout: 10 },
    );
    const logs = `${stdout ?? ""}${stderr ? `\n${stderr}` : ""}`.trim();
    if (logs) {
      detail.push(`podman logs tail:\n${logs}`);
    }
  } catch (err) {
    if (!isLikelyMissingContainerError(err)) {
      detail.push(`podman logs failed: ${err}`);
    }
  }

  return truncateStartFailureDetail(detail.join("\n\n"));
}

async function inspectContainerPids(name: string): Promise<number[]> {
  const { stdout } = await executePodman(
    ["inspect", "--format", "{{.State.Pid}} {{.State.ConmonPid}}", name],
    {
      timeout: STOP_INSPECT_TIMEOUT_S,
      err_on_exit: false,
    },
  );
  const conmonContainers = await getConmonContainers(name);
  const out = `${stdout ?? ""}`.trim();
  if (!out) {
    if (!conmonContainers.length) return [];
    return [
      ...new Set(
        conmonContainers.flatMap((container) => [
          container.conmon_pid,
          ...container.child_pids,
        ]),
      ),
    ];
  }
  const pids = out
    .split(/\s+/g)
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n) && n > 1 && n !== process.pid);
  if (pids.length) {
    return [
      ...new Set([
        ...pids,
        ...conmonContainers.flatMap((container) => [
          container.conmon_pid,
          ...container.child_pids,
        ]),
      ]),
    ];
  }
  if (!conmonContainers.length) return [];
  return [
    ...new Set(
      conmonContainers.flatMap((container) => [
        container.conmon_pid,
        ...container.child_pids,
      ]),
    ),
  ];
}

async function inspectContainerSandboxPath(
  name: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await executePodman(
      ["inspect", "--format", "{{.NetworkSettings.SandboxKey}}", name],
      {
        timeout: STOP_INSPECT_TIMEOUT_S,
        err_on_exit: false,
      },
    );
    return `${stdout ?? ""}`.trim() || undefined;
  } catch (err) {
    logger.warn("start: failed to inspect project network namespace", {
      name,
      err: `${err}`,
    });
    return undefined;
  }
}

async function attachProjectToCgroup({
  project_id,
  name,
  limits,
}: {
  project_id: string;
  name: string;
  limits: ProjectCgroupLimits;
}): Promise<void> {
  const sandboxPath = await inspectContainerSandboxPath(name);
  const result = await executeCode({
    command: "sudo",
    args: [
      "-n",
      "/usr/local/sbin/cocalc-runtime-storage",
      "attach-project-cgroup",
      project_id,
      sandboxPath ?? "-",
      limits.memory_max,
      limits.memory_high,
      limits.memory_low,
      limits.memory_swap_max,
      limits.pids_max,
      limits.cpu_max_quota,
      limits.cpu_max_period,
      limits.cpu_weight,
      limits.io_weight,
      limits.io_class,
    ],
    timeout: ATTACH_PROJECT_CGROUP_TIMEOUT_S,
    err_on_exit: false,
  });
  if (result.exit_code != null && result.exit_code !== 0) {
    throw Error(
      `failed to attach ${name} to its project cgroup: ${result.stderr || result.stdout || `helper exited ${result.exit_code}`}`,
    );
  }
}

async function attachPreparedProjectRuntime({
  project_id,
  runtime,
  cpu_weight,
  io_weight,
}: {
  project_id: string;
  runtime: StartedContainerRuntime;
  cpu_weight: string;
  io_weight: string;
}): Promise<void> {
  const result = await executeCode({
    command: "sudo",
    args: [
      "-n",
      "/usr/local/sbin/cocalc-runtime-storage",
      "attach-prepared-project-runtime",
      project_id,
      runtime.sandbox_path ?? "-",
      `${runtime.init_pid}`,
      `${runtime.conmon_pid}`,
      cpu_weight,
      io_weight,
    ],
    timeout: FINALIZE_PROJECT_RUNTIME_TIMEOUT_S,
    err_on_exit: false,
  });
  if (result.exit_code != null && result.exit_code !== 0) {
    const detail = `${result.stderr || result.stdout || `helper exited ${result.exit_code}`}`;
    throw new ProjectRuntimeFinalizeError(
      `failed to finalize project runtime cgroup for ${project_id}: ${detail}`,
      detail.includes(MANAGED_JOB_CONTAINMENT_ERROR),
    );
  }
}

// Job admission is refused when a previous stop of the project did not
// confirm its cleanup (its state is still "stopping", or "active" for a dead
// generation). The failed start's own cleanup can resolve that.
class ProjectRuntimeFinalizeError extends Error {
  // Set by the failed start once its cleanup of the project cgroup confirmed.
  cleanupConfirmed = false;
  constructor(
    message: string,
    readonly admissionRefused: boolean,
  ) {
    super(message);
  }
}

async function effectiveProjectCgroupLimits(
  requested: ProjectCgroupLimits,
): Promise<ProjectCgroupLimits | undefined> {
  try {
    const poolMax = Number(
      (
        await readFile(join(projectPoolCgroupPath(), "memory.max"), "utf8")
      ).trim(),
    );
    if (!Number.isSafeInteger(poolMax) || poolMax <= 0) return undefined;
    const ceiling = poolMax - PROJECT_LEAF_POOL_HEADROOM_BYTES;
    if (ceiling < MIN_PROJECT_LEAF_MEMORY_MAX_BYTES) return undefined;
    const requestedMax = Number(requested.memory_max);
    const memoryMax =
      requested.memory_max === "max" ||
      !Number.isSafeInteger(requestedMax) ||
      requestedMax > ceiling
        ? ceiling
        : requestedMax;
    const clampToMemoryMax = (value: string): string => {
      if (value === "max") return value;
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed > memoryMax
        ? `${memoryMax}`
        : value;
    };
    return {
      ...requested,
      memory_max: `${memoryMax}`,
      memory_high: clampToMemoryMax(requested.memory_high),
      memory_low: clampToMemoryMax(requested.memory_low),
    };
  } catch {
    return undefined;
  }
}

async function projectCgroupConforms({
  project_id,
  requested,
}: {
  project_id: string;
  requested: ProjectCgroupLimits;
}): Promise<{ conforms: boolean; effective?: ProjectCgroupLimits }> {
  const effective = await effectiveProjectCgroupLimits(requested);
  if (!effective) return { conforms: false };
  const cgroup = join(projectPoolCgroupPath(), `project-${project_id}`);
  try {
    const values = await Promise.all(
      [
        "memory.max",
        "memory.high",
        "memory.low",
        "memory.swap.max",
        "pids.max",
        "cpu.max",
        "cpu.weight",
        "memory.oom.group",
        "cgroup.procs",
      ].map(async (name) =>
        (await readFile(join(cgroup, name), "utf8")).trim(),
      ),
    );
    const [
      memoryMax,
      memoryHigh,
      memoryLow,
      memorySwapMax,
      pidsMax,
      cpuMax,
      cpuWeight,
      memoryOomGroup,
      cgroupProcs,
    ] = values;
    let ioWeightConforms = true;
    try {
      const ioWeight = (
        await readFile(join(cgroup, "io.weight"), "utf8")
      ).trim();
      const defaultIoWeight = ioWeight
        .split(/\r?\n/)
        .find((line) => line.startsWith("default "))
        ?.slice("default ".length);
      ioWeightConforms = defaultIoWeight === effective.io_weight;
    } catch {
      // The io controller is optional; the privileged helper also skips it
      // when the kernel does not expose io.weight for this hierarchy.
    }
    const ioPolicy = await executeCode({
      command: "sudo",
      args: [
        "-n",
        "/usr/local/sbin/cocalc-runtime-storage",
        "verify-project-io-limits",
        project_id,
        effective.io_class,
      ],
      timeout: VERIFY_PROJECT_IO_TIMEOUT_S,
      err_on_exit: false,
    });
    const ioLimitsConform = ioPolicy.exit_code === 0;
    return {
      conforms:
        memoryMax === effective.memory_max &&
        memoryHigh === effective.memory_high &&
        memoryLow === effective.memory_low &&
        memorySwapMax === effective.memory_swap_max &&
        pidsMax === effective.pids_max &&
        cpuMax === `${effective.cpu_max_quota} ${effective.cpu_max_period}` &&
        cpuWeight === effective.cpu_weight &&
        ioWeightConforms &&
        ioLimitsConform &&
        memoryOomGroup === "0" &&
        cgroupProcs.length > 0,
      effective,
    };
  } catch {
    return { conforms: false, effective };
  }
}

export type ProjectCgroupReconcileResult = {
  status: "already_current" | "repaired" | "not_running";
  requested_memory_max?: string;
  effective_memory_max?: string;
};

export async function reconcileProjectCgroup({
  project_id,
  config,
  force = false,
}: {
  project_id: string;
  config?: Configuration;
  force?: boolean;
}): Promise<ProjectCgroupReconcileResult> {
  if (!isValidUUID(project_id)) {
    throw Error("reconcileProjectCgroup: project_id must be valid");
  }
  return await withProjectLifecycleLock(project_id, async () => {
    const name = projectContainerName(project_id);
    if (!(await hasLiveConmonContainer(name))) {
      return { status: "not_running" };
    }
    const requested = projectCgroupLimitsFromPodmanArgs(
      await podmanLimits(config),
      config?.io_class,
    );
    const conformance = await projectCgroupConforms({
      project_id,
      requested,
    });
    if (!force && conformance.conforms) {
      return {
        status: "already_current",
        requested_memory_max: requested.memory_max,
        effective_memory_max: conformance.effective?.memory_max,
      };
    }
    await attachProjectToCgroup({ project_id, name, limits: requested });
    const effective =
      conformance.effective ?? (await effectiveProjectCgroupLimits(requested));
    return {
      status: "repaired",
      requested_memory_max: requested.memory_max,
      effective_memory_max: effective?.memory_max,
    };
  });
}

export async function reconcileProjectNetworkLimits(): Promise<void> {
  const result = await executeCode({
    command: "sudo",
    args: [
      "-n",
      "/usr/local/sbin/cocalc-runtime-storage",
      "reconcile-project-network-limits",
    ],
    timeout: RECONCILE_PROJECT_NETWORK_TIMEOUT_S,
    err_on_exit: false,
  });
  if (result.exit_code !== 0) {
    throw Error(
      `failed to reconcile project network containment: ${result.stderr || result.stdout || `helper exited ${result.exit_code ?? "without a code"}`}`,
    );
  }
}

// Kills and removes the project's cgroup and job scopes and closes its job
// admission. The helper confirms the scopes are empty before it reports
// success, so only exit 0 means the cleanup happened. Returns the failure
// detail, or undefined on success.
async function cleanupProjectCgroupOnce(
  project_id: string,
): Promise<string | undefined> {
  let result: Awaited<ReturnType<typeof executeCode>>;
  try {
    result = await executeCode({
      command: "sudo",
      args: [
        "-n",
        "/usr/local/sbin/cocalc-runtime-storage",
        "cleanup-project-cgroup",
        project_id,
      ],
      timeout: CLEANUP_PROJECT_CGROUP_TIMEOUT_S,
      err_on_exit: false,
    });
  } catch (err) {
    // executeCode rejects (often with a plain string) on a timeout or when
    // the helper cannot be launched, even with err_on_exit: false.
    return `${(err as Error)?.message ?? err}`.trim() || "helper call failed";
  }
  if (result.exit_code === 0) {
    return undefined;
  }
  return (
    `${result.stderr ?? ""}`.trim() ||
    `${result.stdout ?? ""}`.trim() ||
    `helper exited ${result.exit_code ?? "without a code"}`
  );
}

// One retry: a failure is usually the host cgroup lock being busy for a
// moment. Throws if the cleanup still cannot be confirmed, since the
// project's processes are then not known to be gone.
async function cleanupProjectCgroup(project_id: string): Promise<void> {
  let detail = await cleanupProjectCgroupOnce(project_id);
  if (detail == null) return;
  logger.warn("failed to clean project cgroup; retrying once", {
    project_id,
    detail,
  });
  await wait(CLEANUP_PROJECT_CGROUP_RETRY_DELAY_MS);
  detail = await cleanupProjectCgroupOnce(project_id);
  if (detail == null) return;
  // The helper's own diagnostics stay in the host log; the error, which
  // reaches users, names only the kind of failure.
  logger.warn("failed to clean project cgroup", { project_id, detail });
  throw Error(
    `cleanup of the project's processes could not be confirmed (${describeCleanupFailure(detail)}); starting the project again retries it`,
  );
}

function describeCleanupFailure(detail: string): string {
  if (/lock[- ]timeout/i.test(detail)) {
    return "the host was busy starting or stopping another project";
  }
  if (/killed command|timed out|timeout/i.test(detail)) {
    return "the cleanup did not finish in time";
  }
  return "the cleanup helper reported an error";
}

function tryKillPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {}
  try {
    process.kill(-pid, signal);
  } catch {}
}

export async function forceKillContainerProcesses(
  project_id: string,
  name: string,
): Promise<void> {
  const pids = await inspectContainerPids(name);
  if (!pids.length) return;
  logger.warn("stop: force-killing container processes after podman hang", {
    project_id,
    name,
    pids,
  });
  for (const pid of pids) {
    tryKillPid(pid, "SIGKILL");
  }
  await new Promise((resolve) =>
    setTimeout(resolve, STOP_FORCE_KILL_SETTLE_MS),
  );
}

async function cleanupOrphanedLiveContainer({
  project_id,
  name,
  reason,
}: {
  project_id: string;
  name: string;
  reason: string;
}): Promise<void> {
  logger.warn(`stop: ${reason}; forcing process kill via conmon fallback`, {
    project_id,
    name,
  });
  await forceKillContainerProcesses(project_id, name);
  try {
    await podman(["rm", "-f", "-t", `${STOP_RM_PODMAN_TERM_S}`, name], {
      timeout: STOP_RM_TIMEOUT_S,
    });
  } catch (err) {
    if (!isLikelyMissingContainerError(err)) {
      throw err;
    }
  }
}

interface ScriptResolution {
  script: string;
  bundleMount?: { source: string; target: string };
  bundlesMount?: { source: string; target: string };
  bundleVersion?: string;
}

function versionFromPath(value?: string): string | undefined {
  const version = basename(`${value ?? ""}`.trim());
  return version && version !== "current" ? version : undefined;
}

function isSubPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (code != null) {
      return String(code);
    }
  }
  return undefined;
}

async function resolveProjectScript(): Promise<ScriptResolution> {
  const bundlesRootEnv =
    process.env.COCALC_PROJECT_BUNDLES ?? DEFAULT_PROJECT_BUNDLES_ROOT;
  if (!bundlesRootEnv) {
    return { script: DEFAULT_PROJECT_SCRIPT };
  }

  let bundlesRoot: string;
  try {
    bundlesRoot = await realpath(bundlesRootEnv);
  } catch (err) {
    logger.warn("COCALC_PROJECT_BUNDLES path not accessible; falling back", {
      path: bundlesRootEnv,
      error: `${err}`,
    });
    return { script: DEFAULT_PROJECT_SCRIPT };
  }

  const resolveCandidate = async (
    candidate: string,
  ): Promise<{ path: string; mtimeMs: number } | undefined> => {
    try {
      const resolved = await realpath(candidate);
      if (!isSubPath(bundlesRoot, resolved)) {
        logger.warn("bundle candidate outside of root; ignoring", {
          candidate,
          resolved,
        });
        return undefined;
      }
      const info = await stat(resolved);
      if (!info.isDirectory()) {
        logger.warn("bundle candidate is not a directory; ignoring", {
          resolved,
        });
        return undefined;
      }
      return { path: resolved, mtimeMs: info.mtimeMs };
    } catch (err) {
      const code = getErrorCode(err);
      if (code !== "ENOENT") {
        logger.warn("failed to inspect bundle candidate; ignoring", {
          candidate,
          error: `${err}`,
        });
      }
      return undefined;
    }
  };

  let bundleDir: string | undefined;

  const currentCandidate = await resolveCandidate(join(bundlesRoot, "current"));
  if (currentCandidate != null) {
    bundleDir = currentCandidate.path;
  }

  if (bundleDir == null) {
    let newest: { path: string; mtimeMs: number } | undefined;
    let entries;
    try {
      entries = await readdir(bundlesRoot, { withFileTypes: true });
    } catch (err) {
      logger.warn("failed to read bundles directory; falling back", {
        path: bundlesRoot,
        error: `${err}`,
      });
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const candidate = await resolveCandidate(join(bundlesRoot, entry.name));
      if (candidate == null) {
        continue;
      }
      if (newest == null || candidate.mtimeMs > newest.mtimeMs) {
        newest = candidate;
      }
    }

    if (newest != null) {
      bundleDir = newest.path;
    }
  }

  if (bundleDir == null) {
    logger.warn(
      "no suitable bundles found under COCALC_PROJECT_BUNDLES; falling back",
      { path: bundlesRoot },
    );
    return { script: DEFAULT_PROJECT_SCRIPT };
  }

  let entry: readonly string[] | undefined;
  for (const candidate of PROJECT_BUNDLE_ENTRY_CANDIDATES) {
    const hostScriptPath = join(bundleDir, ...candidate);
    try {
      const info = await stat(hostScriptPath);
      if (info.isFile()) {
        entry = [...candidate];
        break;
      }
      logger.warn("bundle entry is not a file; skipping", {
        entry: hostScriptPath,
      });
    } catch (err) {
      const code = getErrorCode(err);
      if (code !== "ENOENT") {
        logger.warn("failed to stat bundle entry; skipping", {
          entry: hostScriptPath,
          error: `${err}`,
        });
      }
    }
  }

  if (!entry) {
    logger.warn("no usable bundle entry found; falling back", {
      bundleDir,
    });
    return { script: DEFAULT_PROJECT_SCRIPT };
  }

  const containerScript = join(PROJECT_BUNDLE_MOUNT_POINT, ...entry);

  logger.info("using project bundle", {
    source: bundleDir,
    script: containerScript,
  });

  return {
    script: containerScript,
    bundleMount: { source: bundleDir, target: PROJECT_BUNDLE_MOUNT_POINT },
    bundlesMount: { source: bundlesRoot, target: PROJECT_BUNDLES_MOUNT_POINT },
    bundleVersion: versionFromPath(bundleDir),
  };
}

async function resolveToolsVersion(
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const toolsPath = `${
    env.COCALC_PROJECT_TOOLS ?? DEFAULT_PROJECT_TOOLS
  }`.trim();
  if (toolsPath) {
    try {
      return versionFromPath(await realpath(toolsPath));
    } catch {
      // ignore missing tools path
    }
  }
  const legacyBundle = `${env.COCALC_PROJECT_BUNDLE ?? ""}`.trim();
  if (legacyBundle) {
    try {
      return versionFromPath(await realpath(legacyBundle));
    } catch {
      // ignore missing legacy bundle path
    }
  }
  return undefined;
}

function prependPathList(current: string | undefined, paths: string[]): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const path of [...paths, ...`${current ?? ""}`.split(":")]) {
    const trimmed = `${path}`.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    entries.push(trimmed);
  }
  return entries.join(":");
}

async function findHostLibatomic(): Promise<string | undefined> {
  const explicit = `${process.env.COCALC_NODE_RUNTIME_LIBATOMIC ?? ""}`.trim();
  const candidates = explicit
    ? [explicit, ...HOST_LIBATOMIC_CANDIDATES]
    : HOST_LIBATOMIC_CANDIDATES;
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // try the next well-known location
    }
  }
  return undefined;
}

// True if both files exist with the same bytes (small libraries only).
async function sameContents(a: string, b: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([readFile(a), readFile(b)]);
    return left.equals(right);
  } catch {
    return false;
  }
}

async function prepareNodeRuntimeCompatLibs(): Promise<
  { source: string; target: string } | undefined
> {
  const libatomic = await findHostLibatomic();
  if (libatomic == null) {
    logger.warn(
      "Node runtime compatibility library libatomic.so.1 not found on host; older project RootFS images may fail before bootstrap",
    );
    return undefined;
  }
  // Host bootstrap publishes a root-owned copy: use it when it is current.
  const published =
    `${process.env.COCALC_NODE_RUNTIME_PUBLISHED_LIBS ?? ""}`.trim() ||
    PUBLISHED_NODE_RUNTIME_COMPAT_LIBS_ROOT;
  if (await sameContents(libatomic, join(published, "libatomic.so.1"))) {
    return { source: published, target: COCALC_RUNTIME_LIB };
  }
  const root =
    `${process.env.COCALC_NODE_RUNTIME_COMPAT_LIBS ?? ""}`.trim() ||
    DEFAULT_NODE_RUNTIME_COMPAT_LIBS_ROOT;
  await mkdir(root, { recursive: true, mode: 0o755 });
  const target = join(root, "libatomic.so.1");
  const staging = await mkdtemp(join(root, ".libatomic-"));
  const stagedTarget = join(staging, "libatomic.so.1");
  try {
    // Never truncate the published library: running Node processes may have
    // this inode mmap'ed, and truncation causes SIGBUS/SIGSEGV under parallel
    // project starts. A same-filesystem rename publishes the complete copy.
    await copyFile(libatomic, stagedTarget);
    await chmod(stagedTarget, 0o644).catch(() => {});
    await rename(stagedTarget, target);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  return { source: root, target: COCALC_RUNTIME_LIB };
}

export function networkArgument() {
  // Allow explicit override when debugging networking behavior.
  const explicit = `${process.env.COCALC_PROJECT_RUNNER_NETWORK ?? ""}`.trim();
  if (explicit) {
    const lowered = explicit.toLowerCase();
    const allowed =
      lowered === "none" ||
      lowered.startsWith("slirp4netns") ||
      lowered.startsWith("pasta");
    if (allowed) {
      return `--network=${explicit}`;
    }
    logger.warn("ignoring unsupported COCALC_PROJECT_RUNNER_NETWORK override", {
      explicit,
    });
  }
  // Default to pasta, which is Podman's normal rootless network mode and the
  // most supported/fastest default for our project containers. slirp4netns is
  // still a valid override and can be useful while debugging network issues,
  // but it is typically slower and should not be the default.
  const defaultNetworkRaw = `${
    process.env.COCALC_PROJECT_RUNNER_NETWORK_DEFAULT ?? "pasta"
  }`
    .trim()
    .toLowerCase();
  const defaultNetwork =
    defaultNetworkRaw === "slirp4netns" ||
    defaultNetworkRaw === "pasta" ||
    defaultNetworkRaw === "none"
      ? defaultNetworkRaw
      : "pasta";
  if (defaultNetwork === "none") {
    return "--network=none";
  }
  if (defaultNetwork === "pasta") {
    const pastaOptionsRaw = `${
      process.env.COCALC_PROJECT_RUNNER_PASTA_OPTIONS ?? "--map-gw"
    }`.trim();
    if (!pastaOptionsRaw) {
      return "--network=pasta";
    }
    return `--network=pasta:${pastaOptionsRaw}`;
  }
  // Rootless pods need host loopback access so project containers can reach
  // host-local conat (mapped as host.containers.internal in env.ts).
  const allowHostLoopbackRaw =
    `${process.env.COCALC_PROJECT_RUNNER_ALLOW_HOST_LOOPBACK ?? "true"}`
      .trim()
      .toLowerCase();
  const allowHostLoopback = !(
    allowHostLoopbackRaw === "0" ||
    allowHostLoopbackRaw === "false" ||
    allowHostLoopbackRaw === "no"
  );
  return allowHostLoopback
    ? "--network=slirp4netns:allow_host_loopback=true"
    : "--network=slirp4netns";
}

async function executableExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function podmanRuntimeArgs(): Promise<string[]> {
  const configured = `${process.env.COCALC_PODMAN_RUNTIME ?? ""}`.trim();
  if (configured) {
    return configured === "default" ? [] : ["--runtime", configured];
  }
  const runtimeCurrent = configuredContainerRuntimeCurrent();
  const bundledCrun = runtimeCurrent ? `${runtimeCurrent}/bin/crun` : undefined;
  if (bundledCrun && (await executableExists(bundledCrun))) {
    return ["--runtime", bundledCrun];
  }
  // crun is preferred where available, but some Ubuntu/cloud images ship
  // Podman configured with runc and no crun package. In that case do not pass
  // --runtime at all; Podman's configured default is the portable choice.
  return (await executableExists("/usr/bin/crun"))
    ? ["--runtime", "/usr/bin/crun"]
    : [];
}

function pastaConatHost(): string | undefined {
  const host =
    `${process.env.COCALC_PROJECT_RUNNER_PASTA_CONAT_HOST ?? ""}`.trim();
  return host || undefined;
}

function slirpConatHost(): string {
  const host =
    `${process.env.COCALC_PROJECT_RUNNER_SLIRP_CONAT_HOST ?? "10.0.2.2"}`.trim();
  return host || "10.0.2.2";
}

// Parse Linux /proc/net/route content and return the default gateway IPv4.
//
// Why we do this:
// - With pasta --map-gw, host services bound on host loopback are reachable
//   from the container via the container's default gateway.
// - This avoids hardcoding host aliases such as 169.254.1.2, which are not
//   universally valid across pasta versions/configurations.
//
// /proc/net/route stores Destination and Gateway as little-endian hex. For the
// default route Destination is 00000000, and Gateway must be byte-reversed when
// converting to dotted-decimal IPv4.
function defaultGatewayFromProcNetRouteContent(
  content: string,
): string | undefined {
  const lines = content.trim().split("\n");
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    // Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
    if (cols.length < 4) continue;
    const destination = cols[1];
    const gatewayHex = cols[2];
    const flagsHex = cols[3];
    if (destination !== "00000000") continue;
    const flags = Number.parseInt(flagsHex, 16);
    // RTF_GATEWAY bit must be set.
    if (Number.isNaN(flags) || (flags & 0x2) === 0) continue;
    if (!/^[0-9a-fA-F]{8}$/.test(gatewayHex)) continue;
    const bytes = gatewayHex.match(/../g);
    if (!bytes || bytes.length !== 4) continue;
    // Example: C0A80401 -> 192.168.4.1 (reverse byte order first).
    const octets = bytes.reverse().map((x) => Number.parseInt(x, 16));
    if (octets.some((x) => Number.isNaN(x))) continue;
    return octets.join(".");
  }
  return undefined;
}

async function defaultGatewayFromProcNetRoute(): Promise<string | undefined> {
  try {
    const content = await readFile("/proc/net/route", "utf8");
    return defaultGatewayFromProcNetRouteContent(content);
  } catch {
    return undefined;
  }
}

async function pastaHostAliasDefaultAddr(
  selectedNetwork: string,
): Promise<string | undefined> {
  // Explicit override always wins.
  const explicit = `${
    process.env.COCALC_PROJECT_RUNNER_PASTA_HOST_ALIAS_ADDR ?? ""
  }`.trim();
  if (explicit) {
    return explicit;
  }
  // Only synthesize a default host alias when pasta is configured with
  // --map-guest-addr. Otherwise we may force host.containers.internal to an
  // unroutable address on older pasta versions.
  if (!selectedNetwork.includes("--map-guest-addr")) {
    if (!selectedNetwork.includes("--map-gw")) {
      return undefined;
    }
    // With --map-gw (and without --map-guest-addr support), host loopback is
    // reachable via the guest default gateway address.
    const gateway = await defaultGatewayFromProcNetRoute();
    if (!gateway) return undefined;
    return gateway;
  }
  const addr = "169.254.1.2";
  return addr || undefined;
}

export async function resolveHostContainersInternalAddress(
  selectedNetwork: string,
): Promise<string | undefined> {
  if (selectedNetwork.startsWith("--network=pasta")) {
    return await pastaHostAliasDefaultAddr(selectedNetwork);
  }
  if (selectedNetwork.startsWith("--network=slirp4netns")) {
    return slirpConatHost();
  }
  return undefined;
}

/**
 * Make host-local conat (CONAT_SERVER at host.containers.internal) reachable
 * from a container on this network, as the project container does: point
 * CONAT_SERVER at a routable address and keep the alias resolving. Mutates
 * env; returns extra podman arguments.
 */
export async function containerConatHostArgs(
  selectedNetwork: string,
  env: Record<string, string>,
): Promise<string[]> {
  const original = env.CONAT_SERVER;
  if (!original || getUrlHostname(original) !== "host.containers.internal")
    return [];
  if (selectedNetwork.startsWith("--network=pasta")) {
    const address =
      pastaConatHost() ??
      (await resolveHostContainersInternalAddress(selectedNetwork));
    if (!address) return [];
    env.CONAT_SERVER = replaceUrlHostname(original, address);
    return ["--add-host", `host.containers.internal:${address}`];
  }
  if (selectedNetwork.startsWith("--network=slirp4netns"))
    env.CONAT_SERVER = replaceUrlHostname(original, slirpConatHost());
  return [];
}

function replaceUrlHostname(value: string, hostname: string): string {
  try {
    const url = new URL(value);
    url.hostname = hostname;
    return url.toString();
  } catch {
    return value;
  }
}

function getUrlHostname(value: string): string | undefined {
  try {
    return new URL(value).hostname;
  } catch {
    return undefined;
  }
}

export function publishHost(): string {
  const value =
    `${process.env.COCALC_PROJECT_RUNNER_PUBLISH_HOST ?? "127.0.0.1"}`
      .trim()
      .toLowerCase();
  if (!value) return "127.0.0.1";
  if (value === "127.0.0.1" || value === "localhost" || value === "::1") {
    return value === "localhost" ? "127.0.0.1" : value;
  }
  if (value === "0.0.0.0" || value === "::") {
    const allowInsecurePublishHostRaw =
      `${process.env.COCALC_PROJECT_RUNNER_ALLOW_INSECURE_PUBLISH_HOST ?? "false"}`
        .trim()
        .toLowerCase();
    const allowInsecurePublishHost =
      allowInsecurePublishHostRaw === "1" ||
      allowInsecurePublishHostRaw === "true" ||
      allowInsecurePublishHostRaw === "yes" ||
      allowInsecurePublishHostRaw === "on";
    if (allowInsecurePublishHost) {
      return value;
    }
    logger.warn(
      "refusing insecure non-loopback publish host without explicit override",
      {
        value,
        overrideVar: "COCALC_PROJECT_RUNNER_ALLOW_INSECURE_PUBLISH_HOST",
      },
    );
    return "127.0.0.1";
  }
  logger.warn("ignoring invalid COCALC_PROJECT_RUNNER_PUBLISH_HOST override", {
    value,
  });
  return "127.0.0.1";
}

type StartOptions = {
  project_id: string;
  config?: Configuration;
  localPath: LocalPathFunction;
  sshServers?: SshServersFunction;
};

type StartResult = {
  state: ProjectState;
  ssh_port: number;
  http_port: number;
  project_bundle_version?: string;
  tools_version?: string;
  phase_timings_ms?: Record<string, number>;
};

export async function start(opts: StartOptions): Promise<StartResult> {
  if (!isValidUUID(opts.project_id)) {
    throw Error("start: project_id must be valid");
  }
  const lockRequestedAt = Date.now();
  return await withProjectLifecycleLock(opts.project_id, async () => {
    const lifecycleLockWait = Date.now() - lockRequestedAt;
    // the runtime uid self-check runs again after each start, whatever its
    // outcome
    const result = await startUnlockedResolvingStaleAdmission(opts).finally(
      scheduleRuntimeUidCheck,
    );
    result.phase_timings_ms = {
      ...result.phase_timings_ms,
      lifecycle_lock_wait: lifecycleLockWait,
    };
    return result;
  });
}

// A previous stop that could not confirm its cleanup leaves job admission
// closed, and the next start then fails to finalize. That failed start cleans
// the project cgroup up; only when that cleanup is confirmed is the start
// retried, once. Containment is never assumed: anything else fails the start.
async function startUnlockedResolvingStaleAdmission(
  opts: StartOptions,
): Promise<StartResult> {
  try {
    return await startUnlocked(opts, { mayRetry: true });
  } catch (err) {
    if (!isRetryableRefusal(err)) {
      throw explainRefusedAdmission(err);
    }
    logger.warn(
      "start: job admission was refused after an unconfirmed earlier cleanup; cleaned up, retrying the start once",
      { project_id: opts.project_id, err: err.message },
    );
  }
  try {
    return await startUnlocked(opts, { mayRetry: false });
  } catch (err) {
    throw explainRefusedAdmission(err);
  }
}

function isRefusedAdmission(err: unknown): err is ProjectRuntimeFinalizeError {
  return err instanceof ProjectRuntimeFinalizeError && err.admissionRefused;
}

function isRetryableRefusal(err: unknown): err is ProjectRuntimeFinalizeError {
  return isRefusedAdmission(err) && err.cleanupConfirmed;
}

function explainRefusedAdmission(err: unknown): unknown {
  if (!isRefusedAdmission(err)) return err;
  return Error(
    err.cleanupConfirmed
      ? `${err.message} -- job admission still could not be confirmed after cleaning up this project's processes; try starting the project again in a minute`
      : `${err.message} -- a previous run of this project did not finish cleaning up its processes, and that cleanup could not be confirmed yet; try starting the project again in a minute`,
  );
}

// Container states that hold no mount in use.
const CONTAINER_STATES_AT_REST = new Set([
  "configured",
  "created",
  "exited",
  "stopped",
]);

/**
 * Whether no container of the project is alive: neither the project's own
 * nor a sidecar's (every one has the project id in its name), as Podman and
 * conmon see them. Any doubt answers false. Only the project's start may use
 * this to replace its rootfs mount.
 */
export async function projectContainersGone(
  project_id: string,
): Promise<boolean> {
  if (!isValidUUID(project_id)) return false;
  const { stdout } = await podman(
    ["ps", "-a", "--format", "{{.Names}}|{{.State}}"],
    { timeout: 30 },
  );
  for (const line of `${stdout ?? ""}`.split("\n")) {
    const [name, state] = line.trim().split("|");
    if (!name?.includes(project_id)) continue;
    if (!CONTAINER_STATES_AT_REST.has(`${state ?? ""}`.trim().toLowerCase())) {
      return false;
    }
  }
  for (const [name, proc] of await getConmonContainerProcesses()) {
    if (name.includes(project_id) || proc.project_id === project_id) {
      return false;
    }
  }
  return true;
}

async function umountViewsIfAny(project_id: string): Promise<void> {
  if (await projectHasViews(project_id)) {
    await umountProjectViews(project_id);
  }
}

/**
 * The start's runtime identity. Separate only if, beyond the host-wide gates
 * (runtime-host.ts), this project's dirs are where the root helper accepts
 * view sources; otherwise keep-id with the reason, which the launch gate
 * (podman-launch.ts) refuses on a host configured for separate.
 */
export async function separateIdentityForStart({
  project_id,
  home,
  scratch,
  sharedScratch,
}: {
  project_id: string;
  home: string;
  scratch?: string;
  sharedScratch?: string;
}): Promise<RuntimeIdentity> {
  const identity = await runtimeIdentityForStart({ sharedScratch });
  if (identity.mode !== "separate") return identity;
  const wrong: string[] = [];
  const sources: string[] = [];
  const check = (kind: ProjectViewKind, path: string) => {
    sources.push(path);
    if (path !== projectViewSource(project_id, kind)) {
      wrong.push(
        `${kind} ${path} is not ${projectViewSource(project_id, kind)}`,
      );
    }
  };
  check("home", home);
  if (scratch) check("scratch", scratch);
  check("secrets", projectSecretsHostPath(project_id));
  check("browser-run", projectBrowserRunHostPath(project_id));
  // the views keep their sources' mount flags: no setuid files, no devices
  try {
    wrong.push(...viewSourceMountFailures(await readMountinfo(), sources));
  } catch (err) {
    wrong.push(`cannot read mountinfo: ${err}`.slice(0, 200));
  }
  if (wrong.length === 0) return identity;
  const status = {
    configured: identity.status.configured,
    effective: "keep-id" as const,
    reason: "host-unsafe" as const,
    detail: wrong.join("; ").slice(0, 500),
  };
  logger.warn("separate runtime uid unavailable for this start; refusing it", {
    project_id,
    ...status,
  });
  // health shows what this start did, not the host-wide decision
  noteRuntimeUidModeStatus(status);
  return {
    mode: "keep-id",
    usernsArgs: keepIdUsernsArgs(),
    status,
  };
}

const SHARED_VIEW_STALE =
  "a running sandbox of this project still uses its earlier files; try again when it ends";

async function projectMountSources({
  project_id,
  separate,
  sources,
  shared,
}: {
  project_id: string;
  separate?: { uid: number };
  sources: Partial<Record<ProjectViewKind, string>>;
  // views already mounted and shared with a running sandbox: reused (they
  // must still show their sources), never mounted again (the helper
  // refuses a view that is already mounted)
  shared?: ReadonlySet<ProjectViewKind>;
}): Promise<Partial<Record<ProjectViewKind, string>>> {
  if (separate == null) return sources;
  const views: Partial<Record<ProjectViewKind, string>> = {};
  for (const kind of Object.keys(sources) as ProjectViewKind[]) {
    if (sources[kind] == null) continue;
    if (shared?.has(kind)) {
      if (!(await projectViewCurrent(project_id, kind, separate.uid))) {
        throw Error(SHARED_VIEW_STALE);
      }
      views[kind] = projectViewPath(project_id, kind);
      continue;
    }
    views[kind] = await mountProjectView({
      project_id,
      kind,
      uid: separate.uid,
    });
  }
  return views;
}

async function startUnlocked(
  { project_id, config = {}, localPath, sshServers: _sshServers }: StartOptions,
  // Whether the caller retries a refused admission whose cleanup confirmed;
  // such a failure is then not reported as the start's outcome.
  { mayRetry }: { mayRetry: boolean },
): Promise<StartResult> {
  logger.debug("start", {
    project_id,
    config: redactConfigurationForLog(config),
  });

  if (starting.has(project_id) || stopping.has(project_id)) {
    logger.debug("starting/stopping -- already running");
    return { state: "starting", ssh_port: 0, http_port: 0 };
  }

  const lro_op_id = config?.lro_op_id;
  const report = (event: ProgressEvent) =>
    reportProgress({ project_id, op_id: lro_op_id, event });
  const timings = createPhaseTimingRecorder();
  const totalStarted = Date.now();
  const mountedHere = { rootfs: false, views: false };
  // the views a running sandbox shares with this start (separate only)
  let sharedViews: Set<ProjectViewKind> | undefined;
  try {
    starting.add(project_id);
    report({ type: "start-project", progress: 0 });
    const name = projectContainerName(project_id);
    const { podmanReportsLiveProjectRunning } = await timings.measure(
      "container_preflight",
      async () => {
        const hasLiveProjectContainer = await hasLiveConmonContainer(name);
        let podmanReportsLiveProjectRunning = false;
        if (hasLiveProjectContainer) {
          podmanReportsLiveProjectRunning =
            await podmanReportsRunningContainer(name);
        }
        if (hasLiveProjectContainer && !podmanReportsLiveProjectRunning) {
          logger.warn(
            "start: found live project processes without podman metadata; cleaning up before relaunch",
            {
              project_id,
              name,
            },
          );
          await cleanupOrphanedLiveContainer({
            project_id,
            name,
            reason:
              "start found live project container without podman metadata",
          });
          podmanReportsLiveProjectRunning = false;
        }
        return { hasLiveProjectContainer, podmanReportsLiveProjectRunning };
      },
    );

    let { home, scratch, quota_applied } = await timings.measure(
      "resolve_initial_paths",
      async () =>
        await localPath({
          project_id,
          disk: config?.disk,
          scratch: config?.scratch,
          ensure: false,
          applyQuota: config?.storage_quota_prepared !== true,
        }),
    );
    logger.debug("start: resolved home and scratch", {
      project_id,
      home,
      scratch,
    });
    report({
      type: "start-project",
      progress: 5,
      desc: "resolved home and scratch paths",
    });

    await timings.measure("restore_backup", async () => {
      await maybeRestoreFromBackup({
        project_id,
        home,
        restore: config?.restore,
        restore_backup_id: config?.restore_backup_id,
        lro_op_id,
      });
    });

    ({ home, scratch, quota_applied } = await timings.measure(
      "ensure_local_path",
      async () => {
        if (
          config?.storage_quota_prepared === true &&
          config?.scratch_prepared === true
        ) {
          // The project host has already verified both volume identities,
          // reset scratch when needed, and applied the authoritative quotas.
          // Re-running Subvolume.init here issues redundant Btrfs probes on
          // every warm start and can stall behind unrelated filesystem work.
          return { home, scratch, quota_applied: true };
        }
        return await localPath({
          project_id,
          disk: config?.disk,
          scratch: config?.scratch,
          ensure: true,
          resetScratch:
            !podmanReportsLiveProjectRunning &&
            config?.scratch_prepared !== true,
          applyQuota: config?.storage_quota_prepared !== true,
        });
      },
    ));

    const image = getImage(config);
    const sharedScratchMount = await timings.measure(
      "resolve_shared_scratch",
      async () => await resolveSharedScratchMount(),
    );
    const identity = await timings.measure(
      "resolve_runtime_identity",
      async () =>
        await separateIdentityForStart({
          project_id,
          home,
          scratch,
          sharedScratch: sharedScratchMount?.source,
        }),
    );
    // The pinned OCI runtime (oci-runtime.ts): on a separate (or invalid)
    // host, checked here before any podman create, refusing with the reason.
    const uidState = hostRuntimeUidMode().state;
    if (uidState !== "keep-id") {
      await timings.measure(
        "check_oci_runtime",
        async () =>
          await requireOciRuntimeForStart(project_id, { mode: uidState }),
      );
    }
    // The launch gate: a host configured for separate (or misconfigured)
    // refuses here, before any mount or podman create, instead of starting
    // the project as keep-id.
    const launchPolicy = projectLaunchPolicy(identity, {
      extraUserArgs: ["--user", "0:0"],
    });
    const separate = identity.mode === "separate" ? identity : undefined;
    if (separate != null) {
      await timings.measure("prepare_separate_runtime", async () => {
        // Every separate start re-applies the data root's hardening, and
        // takes down views a crashed earlier start may have left behind
        // (with the rootfs, whose idmapped upper is one of them). Views and
        // a rootfs that a running sandbox of this project holds (counted
        // under this lifecycle lock, see acquireSeparateSandbox) are shared
        // instead: reused, and never taken down by this start.
        await hardenProjectDataRoot();
        // a browser left from before this start holds the leftovers only
        // while Podman lists it
        await releaseGoneBrowserLeases(project_id, "check");
        if (sandboxHolderCount(project_id) > 0) {
          sharedViews = mountedProjectViewKinds(
            project_id,
            await readMountinfo(),
          );
        } else if (await projectHasViews(project_id)) {
          // proof and detach in one step under the rootfs lock
          await detachRootfsLeftovers(project_id, {
            proveUnused: async () => await projectContainersGone(project_id),
            alsoDetach: async () => await umountProjectViews(project_id),
          });
        }
      });
    }
    report({
      type: "start-project",
      progress: 20,
      desc: "mounting rootfs...",
    });

    const rootfs = await timings.measure(
      "mount_rootfs",
      async () =>
        await mountRootFs({
          project_id,
          home,
          config,
          idmapUid: separate?.uid,
          // only the start may replace a mount that differs from this one
          proveUnused: async () => await projectContainersGone(project_id),
        }),
    );
    mountedHere.rootfs = true;
    report({
      type: "start-project",
      progress: 40,
      desc: "mounted rootfs",
    });
    logger.debug("start: got rootfs", { project_id, rootfs });

    const {
      script: projectScript,
      bundleMount,
      bundlesMount,
      bundleVersion,
    } = await timings.measure(
      "resolve_project_script",
      async () => await resolveProjectScript(),
    );

    const mounts = getCoCalcMounts();
    const compatLibMount = await timings.measure(
      "prepare_node_runtime_compat_libs",
      async () => await prepareNodeRuntimeCompatLibs(),
    );
    if (compatLibMount != null) {
      mounts[compatLibMount.source] = compatLibMount.target;
    }
    if (bundleMount != null) {
      let replaced = false;
      for (const source of Object.keys(mounts)) {
        if (mounts[source] === COCALC_SRC) {
          delete mounts[source];
          replaced = true;
          break;
        }
      }
      mounts[bundleMount.source] = bundleMount.target;
      if (!replaced) {
        logger.warn(
          "expected to replace default project mount but did not find it",
          { bundleSource: bundleMount.source },
        );
      }
      if (bundlesMount != null) {
        mounts[bundlesMount.source] = bundlesMount.target;
      }
    }

    logger.debug("start: resolved project script", {
      project_id,
      script: projectScript,
    });
    const { env, toolsVersion } = await timings.measure(
      "build_environment",
      async () => {
        const env = await getEnvironment({
          project_id,
          env: config?.env,
          HOME: DEFAULT_PROJECT_RUNTIME_HOME,
          image,
        });
        const toolsVersion = await resolveToolsVersion(env);
        return { env, toolsVersion };
      },
    );

    if (bundleMount != null) {
      env.PATH = env.PATH
        ? `${projectBundleBinPathPrefix()}:${env.PATH}`
        : projectBundleBinPathPrefix();
    }
    env.LD_LIBRARY_PATH = prependPathList(env.LD_LIBRARY_PATH, [
      ...(compatLibMount == null ? [] : [COCALC_RUNTIME_LIB]),
      COCALC_LIB,
    ]);
    env.COCALC_PROJECT_SSH_START_SCRIPT = join(
      DEFAULT_PROJECT_RUNTIME_HOME,
      START_PROJECT_SSH,
    );

    report({
      type: "start-project",
      progress: 42,
      desc: "got env variables",
    });

    await timings.measure("prepare_home", async () => {
      await mkdir(home, { recursive: true });
      logger.debug("start: created home", { project_id });
      report({
        type: "start-project",
        progress: 48,
        desc: "created HOME",
      });

      await ensureConfFilesExists(home);
      report({
        type: "start-project",
        progress: 50,
        desc: "created conf files",
      });
      logger.debug("start: created conf files", { project_id });

      await writeStartupScripts(home);
      logger.debug("start: wrote startup scripts", { project_id });

      report({
        type: "start-project",
        progress: 52,
        desc: "wrote startup scripts",
      });

      await writeSshAuthorizedKeys({
        home,
        sshProxyPublicKey: config?.ssh_proxy_public_key,
        authorizedKeys: config?.authorized_keys,
      });
      logger.debug("start: wrote ssh authorized_keys", { project_id });

      await setupDataPath(home);

      report({
        type: "start-project",
        progress: 55,
        desc: "setup project directories",
      });

      logger.debug("start: setup data path", { project_id });
      if (config.secret) {
        await writeSecretToken(home, config.secret!);
        logger.debug("start: wrote secret", { project_id });
      }
    });

    if (config.disk && !quota_applied) {
      // TODO: maybe this should be done in parallel with other things
      // to make startup time slightly faster (?) -- could also be incorporated
      // into mount.
      await timings.measure(
        "set_quota",
        async () => await setQuota(project_id, config.disk!),
      );
      logger.debug("start: set disk quota", { project_id });
    }
    report({
      type: "start-project",
      progress: 80,
      desc: "configured quotas",
    });
    const projectSecretsPath = await timings.measure(
      "prepare_project_secrets",
      async () =>
        await writeProjectSecretsHostPath({
          project_id,
          secrets: config?.secrets,
          inPlace: sharedViews?.has("secrets"),
        }),
    );
    const browserRunPath = await timings.measure(
      "prepare_browser_run_dir",
      async () =>
        await prepareProjectBrowserRunHostPath(project_id, {
          inPlace: sharedViews?.has("browser-run"),
        }),
    );
    // The container's view of each dir: the dir itself (keep-id), or its
    // idmapped view (separate), so files on disk keep the runtime user as
    // owner while the project user is a different host uid.
    mountedHere.views = separate != null;
    const views = await timings.measure(
      "mount_project_views",
      async () =>
        await projectMountSources({
          project_id,
          separate,
          sources: {
            home,
            scratch: scratch || undefined,
            secrets: projectSecretsPath,
            "browser-run": browserRunPath,
          },
          shared: sharedViews,
        }),
    );
    const configuredSshPort =
      Number.isInteger(config?.ssh_port) && (config?.ssh_port ?? 0) > 0
        ? Number(config?.ssh_port)
        : undefined;
    const configuredHttpPort =
      Number.isInteger(config?.http_port) && (config?.http_port ?? 0) > 0
        ? Number(config?.http_port)
        : undefined;
    const { ssh_port, http_port } = await timings.measure(
      "allocate_ports",
      async () => {
        const ssh_port = configuredSshPort ?? (await getPort());
        let http_port = configuredHttpPort ?? (await getPort());
        // avoid rare collision with ssh_port when ports are probed locally
        if (configuredHttpPort == null && http_port === ssh_port) {
          http_port = await getPort();
        }
        return { ssh_port, http_port };
      },
    );

    const args: string[] = [];
    args.push("create");
    // a separate host: exactly the policy's pinned runtime; keep-id: today's
    // choice, reported
    const pinnedRuntime = policyRuntimeArgs(launchPolicy);
    const runtimeArgs =
      pinnedRuntime ??
      (await timings.measure(
        "resolve_podman_runtime",
        async () => await podmanRuntimeArgs(),
      ));
    if (pinnedRuntime == null) noteKeepIdRuntime(runtimeArgs);
    args.push(...runtimeArgs);
    // Podman 4.9 cannot reliably enforce rootless per-container limits on the
    // production cgroup layout. Keep it from moving descendants out of the
    // root-owned aggregate pool; the pre-exec launcher provides containment.
    args.push("--cgroups=disabled");
    // Leave setuid/setgid working inside the project so passwordless sudo can
    // elevate to container root under the rootless user namespace.
    args.push(...identity.usernsArgs);
    args.push("--user", "0:0");
    // The hosts' default profile plus refusals for IPv4 IP options, MPTCP
    // sockets and socketcall (see project-seccomp.ts).
    args.push(
      "--security-opt",
      `seccomp=${await timings.measure(
        "resolve_seccomp_profile",
        async () => await projectSeccompProfilePath(),
      )}`,
    );
    args.push("--label", `project_id=${project_id}`, "--label", `role=project`);
    args.push("--replace");
    const originalConatServer = env.CONAT_SERVER;
    const selectedNetwork = networkArgument();
    args.push(selectedNetwork);
    const originalConatHost = getUrlHostname(originalConatServer);
    const conatUsesDefaultHostAlias =
      originalConatHost === "host.containers.internal";
    const explicitPastaConatHost = pastaConatHost();
    const slirpConatServer = conatUsesDefaultHostAlias
      ? replaceUrlHostname(originalConatServer, slirpConatHost())
      : originalConatServer;
    if (selectedNetwork.startsWith("--network=pasta")) {
      const resolvedPastaConatHost =
        explicitPastaConatHost ??
        (conatUsesDefaultHostAlias
          ? await resolveHostContainersInternalAddress(selectedNetwork)
          : undefined);
      if (resolvedPastaConatHost && conatUsesDefaultHostAlias) {
        env.CONAT_SERVER = replaceUrlHostname(
          originalConatServer,
          resolvedPastaConatHost,
        );
        logger.debug("using pasta conat host", {
          project_id,
          conat_server: env.CONAT_SERVER,
          host: resolvedPastaConatHost,
          explicit: !!explicitPastaConatHost,
        });
      }

      const pastaHostAliasAddr = conatUsesDefaultHostAlias
        ? resolvedPastaConatHost
        : undefined;
      if (pastaHostAliasAddr) {
        // Preserve host.containers.internal for software inside the project that
        // expects this alias, but point it at an actually routable address.
        args.push(
          "--add-host",
          `host.containers.internal:${pastaHostAliasAddr}`,
        );
      }

      // Startup assumption check: with pasta, we expect a host path that can
      // reliably reach conat.
      const hasNoMapGw = selectedNetwork.includes("--no-map-gw");
      let conatHost = "";
      let conatPort: number | undefined;
      try {
        const url = new URL(env.CONAT_SERVER);
        conatHost = url.hostname;
        conatPort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      } catch {
        // keep defaults on parse failure
      }
      const expectedPastaHost =
        explicitPastaConatHost ??
        (conatUsesDefaultHostAlias ? pastaHostAliasAddr : conatHost);
      const assumptionsOk =
        !!conatHost &&
        conatHost === expectedPastaHost &&
        (!explicitPastaConatHost || !hasNoMapGw);
      logger.info("pasta startup assumptions", {
        project_id,
        ok: assumptionsOk,
        selectedNetwork,
        conatHost,
        conatPort,
        expectedPastaHost,
        hasNoMapGw,
        pastaHostAliasAddr,
        explicitPastaConatHost,
      });
      if (!assumptionsOk) {
        logger.warn(
          "pasta startup assumptions not met; connectivity to conat may fail",
          {
            project_id,
            selectedNetwork,
            conat_server: env.CONAT_SERVER,
            expectedPastaHost,
            hasNoMapGw,
            pastaHostAliasAddr,
            explicitPastaConatHost,
          },
        );
      }
    } else if (
      selectedNetwork.startsWith("--network=slirp4netns") &&
      conatUsesDefaultHostAlias
    ) {
      env.CONAT_SERVER = slirpConatServer;
      logger.debug("using slirp conat host", {
        project_id,
        conat_server: env.CONAT_SERVER,
      });
    }
    const publishHostValue = publishHost();
    args.push("-p", `${publishHostValue}:${ssh_port}:22`);
    args.push(
      "-p",
      `${publishHostValue}:${http_port}:${env.COCALC_PROXY_PORT ?? DEFAULT_PROJECT_PROXY_PORT}`,
    );
    if (config.gpu) {
      args.push("--device", "nvidia.com/gpu=all");
      args.push("--security-opt", "label=disable");
    }

    args.push("--name", name);
    args.push("--hostname", name);

    for (const path in mounts) {
      args.push(
        mountArg({ source: path, target: mounts[path], readOnly: true }),
      );
    }
    args.push(mountArg({ source: views.home!, target: env.HOME }));
    if (scratch) {
      args.push(mountArg({ source: views.scratch!, target: "/tmp" }));
    } else if (config.tmp) {
      args.push(
        "--mount",
        `type=tmpfs,tmpfs-size=${config.tmp},tmpfs-mode=1777,destination=/tmp`,
      );
    }
    if (sharedScratchMount && separate == null) {
      args.push(
        mountArg({
          source: sharedScratchMount.source,
          target: sharedScratchMount.target,
        }),
      );
    }
    args.push(
      mountArg({
        source: views.secrets!,
        target: PROJECT_SECRETS_MOUNT_PATH,
        readOnly: true,
      }),
    );
    args.push(
      mountArg({
        source: views["browser-run"]!,
        target: SHARED_BROWSER_RUN_DIR,
      }),
    );

    for (const key in env) {
      args.push("-e", `${key}=${env[key]}`);
    }

    const limitArgs = await timings.measure(
      "resolve_cgroup_limits",
      async () => await podmanLimits(config),
    );
    const projectCgroupLimits = projectCgroupLimitsFromPodmanArgs(
      limitArgs,
      config?.io_class,
    );
    // The root helper applies controller-backed limits to the project leaf.
    // Podman remains cgroup-disabled so it cannot move the runtime elsewhere.
    args.push(...withoutPodmanCgroupLimits(limitArgs));

    // --init = have podman inject a tiny built in init script so we don't get zombies.
    args.push("--init");
    args.push("--init-path", "/usr/bin/catatonit");

    args.push("--rootfs", rootfs);
    args.push(nodePath);
    args.push(projectScript, "--sshd", "--init", PROJECT_STARTUP_SCRIPT_PATH);

    logger.debug("start: launching container - ", name);
    try {
      // Creation and initial runtime startup use separate leaves under the
      // bounded host-level reserve. The project runtime leaf keeps all hard
      // project limits and has no network until verified migration into the
      // final per-project cgroup after Podman reports the container running.
      await timings.measure(
        "podman_create",
        async () =>
          await podman(args, {
            launcher: projectStartupPodmanLauncher(project_id),
            policy: launchPolicy,
          }),
      );
      await timings.measure(
        "podman_start",
        async () =>
          await podman(["start", name], {
            launcher: projectCgroupPodmanLauncher(project_id, {
              ...projectCgroupLimits,
              cpu_weight: PROJECT_STARTUP_CPU_WEIGHT,
            }),
          }),
      );
    } catch (err) {
      await podman(["rm", "-f", "-t", "0", name], { timeout: 10 }).catch(
        () => {},
      );
      throw err;
    }
    const { runtime, timedOut } = await timings.measure(
      "verify_container_running",
      async () => await waitForStartedContainer(name),
    );
    if (!runtime) {
      // Asking a podman that just timed out for more detail would only wait.
      const detail = timedOut ? "" : await collectStartFailureDetail(name);
      await podman(["rm", "-f", "-t", "0", name], { timeout: 10 }).catch(
        (err) => {
          if (!isLikelyMissingContainerError(err)) {
            logger.warn("start: failed to remove early-exited container", {
              project_id,
              name,
              err: `${err}`,
            });
          }
        },
      );
      throw Error(
        timedOut
          ? `podman did not report whether project container ${name} is running within ${START_INSPECT_DEADLINE_MS / 1000}s`
          : `project container ${name} exited before reporting a running state${detail ? `\n${detail}` : ""}`,
      );
    }
    if (launchPolicy.runtime != null) {
      // conmon was told to run exactly the pinned runtime, which is still the
      // verified file; otherwise the container is stopped without running
      // any runtime (no podman rm here) and the host refuses further starts
      const last = await timings.measure(
        "verify_oci_runtime",
        async () =>
          await verifyStartedRuntime({
            project_id,
            init_pid: runtime.init_pid,
            conmon_pid: runtime.conmon_pid,
            inspect_oci_runtime: runtime.oci_runtime,
            deps: REAL_POST_START_DEPS(),
          }),
      );
      if (last.matched !== true)
        throw new OciRuntimeUnavailableError(["runtime-mismatch"]);
    }
    try {
      await timings.measure(
        "finalize_project_cgroup",
        async () =>
          await attachPreparedProjectRuntime({
            project_id,
            runtime,
            cpu_weight: projectCgroupLimits.cpu_weight,
            io_weight: projectCgroupLimits.io_weight,
          }),
      );
    } catch (err) {
      await podman(["rm", "-f", "-t", "0", name], { timeout: 10 }).catch(
        () => {},
      );
      throw err;
    }
    report({
      type: "start-project",
      progress: 85,
      desc: "launched project container",
    });
    if (separate != null) {
      // Podman relaxes the parents of the paths it's given; the daemon's own
      // state must stay private after a separate start (reported, restored).
      await checkDaemonStateAfterSeparateStart();
    }

    report({
      type: "start-project",
      progress: 100,
      desc: "started",
    });
    timings.phase_timings_ms.total = Date.now() - totalStarted;
    timings.phase_timings_ms.unattributed = Math.max(
      0,
      timings.phase_timings_ms.total -
        Object.entries(timings.phase_timings_ms)
          .filter(([phase]) => phase !== "total")
          .reduce((sum, [_phase, duration]) => sum + duration, 0),
    );

    return {
      state: "running",
      ssh_port,
      http_port,
      project_bundle_version: bundleVersion,
      tools_version: toolsVersion,
      phase_timings_ms: timings.phase_timings_ms,
    };
  } catch (err) {
    // Undo only what this start mounted: a start refused because the rootfs
    // or the views may still be in use must not take them down itself. While
    // a sandbox shares them, only this start's own rootfs lease goes.
    const sandboxShares = sharedViews != null;
    if (mountedHere.rootfs && sandboxShares) {
      await unmountRootFs(project_id).catch((unmountErr) => {
        logger.warn("start: failed to release rootfs after startup error", {
          project_id,
          err: `${unmountErr}`,
        });
      });
    } else if (mountedHere.rootfs) {
      await unmountAllRootFs(project_id).catch((unmountErr) => {
        logger.warn("start: failed to unmount rootfs after startup error", {
          project_id,
          err: `${unmountErr}`,
        });
      });
    }
    if (mountedHere.views && !sandboxShares) {
      await umountViewsIfAny(project_id).catch((unmountErr) => {
        logger.warn(
          "start: failed to unmount project views after startup error",
          {
            project_id,
            err: `${unmountErr}`,
          },
        );
      });
    }
    await (
      sandboxShares && sharedViews!.has("secrets")
        ? emptyDirInPlace(projectSecretsHostPath(project_id))
        : cleanupProjectSecretsHostPath(project_id)
    ).catch((cleanupErr) => {
      logger.warn("start: failed to clean up project secrets after error", {
        project_id,
        err: `${cleanupErr}`,
      });
    });
    const cleanupDetail = await cleanupProjectCgroupOnce(project_id).catch(
      (cleanupErr) => `${cleanupErr}`,
    );
    if (cleanupDetail != null) {
      logger.warn("start: failed to clean project cgroup after error", {
        project_id,
        err: cleanupDetail,
      });
    } else if (err instanceof ProjectRuntimeFinalizeError) {
      err.cleanupConfirmed = true;
    }
    // Progress events publish asynchronously, so an attempt that will be
    // retried must not report an error that could land after its success.
    if (!(mayRetry && isRetryableRefusal(err))) {
      report({ type: "start-project", error: explainRefusedAdmission(err) });
    }
    throw err;
  } finally {
    starting.delete(project_id);
  }
}

// projects we are definitely stopping right now
export const stopping = new Set<string>();
export async function stop(opts: {
  project_id?: string;
  force?: boolean;
  /** See the runner API in conat/project/runner/run.ts. */
  begin_before?: number;
}) {
  if (!opts.project_id) {
    await stopAll(opts.force);
    return;
  }
  if (!isValidUUID(opts.project_id)) {
    throw Error(`stop: project_id '${opts.project_id}' must be a uuid`);
  }
  return await withProjectLifecycleLock(opts.project_id, async () => {
    // under the lock: waiting for it can take longer than the caller waits
    assertStopNotLate(opts);
    await stopUnlocked({ project_id: opts.project_id! }).finally(
      scheduleRuntimeUidCheck,
    );
  });
}

async function stopUnlocked({ project_id }: { project_id: string }) {
  logger.debug("stop", { project_id });
  if (ociRuntimeQuarantined(project_id)) {
    // podman stop/rm would run the container's recorded runtime, the one
    // that failed the check: removing it is an operator step (the podman
    // gate refuses it too)
    throw Error(
      "this project's container was started with an unexpected runtime and was stopped without it; an operator removes it after fixing the runtime",
    );
  }
  if (stopping.has(project_id) || starting.has(project_id)) {
    return;
  }
  try {
    stopping.add(project_id);
    try {
      // First its browsers: they use its rootfs, and may share its network.
      const browsersLeft = await stopProjectBrowserContainers(project_id);
      const name = projectContainerName(project_id);
      if (await containerExists(name)) {
        try {
          await podman(["rm", "-f", "-t", `${STOP_RM_PODMAN_TERM_S}`, name], {
            timeout: STOP_RM_TIMEOUT_S,
          });
          if (await hasLiveConmonContainer(name)) {
            await cleanupOrphanedLiveContainer({
              project_id,
              name,
              reason:
                "podman rm returned success but the live project container is still running",
            });
          }
        } catch (err) {
          const hasConmonFallback = (await getConmonContainer(name)) != null;
          if (hasConmonFallback && isLikelyMissingContainerError(err)) {
            logger.warn(
              "stop: podman metadata is missing for a live project container",
              {
                project_id,
                name,
                err: `${err}`,
              },
            );
            await cleanupOrphanedLiveContainer({
              project_id,
              name,
              reason: "podman metadata is missing for a live project container",
            });
          } else if (!isLikelyTimeoutError(err)) {
            throw err;
          } else {
            // Workaround: we sometimes see podman rm -f hang unexpectedly in production.
            // Docker did not show this behavior for us; root cause is still unclear.
            // If rm hangs, force-kill container processes by pid and retry rm once.
            logger.warn("stop: podman rm timed out; forcing process kill", {
              project_id,
              name,
              err: `${err}`,
            });
            await forceKillContainerProcesses(project_id, name);
            await podman(["rm", "-f", "-t", `${STOP_RM_PODMAN_TERM_S}`, name], {
              timeout: STOP_RM_TIMEOUT_S,
            });
            if (await hasLiveConmonContainer(name)) {
              await cleanupOrphanedLiveContainer({
                project_id,
                name,
                reason:
                  "podman rm returned success after timeout recovery but the live project container is still running",
              });
            }
          }
        }
      } else {
        logger.debug("stop: container not found; skipping rm", {
          project_id,
          name,
        });
      }
      // Release every overlay lease, but do not synchronously force a kernel
      // unmount while holding the project lifecycle lock. A quick restart can
      // cancel the delayed disposal and reuse the image-validated mount;
      // otherwise the lease manager detaches it after its grace period.
      let viewsHeld = false;
      if (await projectHasViews(project_id)) {
        // The leases of the browsers Podman no longer lists go back; a
        // browser it still lists (or any, when it can't tell) keeps its
        // lease, and the views and rootfs stay mounted for it.
        await releaseGoneBrowserLeases(project_id, browsersLeft ?? "unknown");
        const browsersHold = browsersLeft == null || browsersLeft.length > 0;
        if (browsersHold) {
          logger.error(
            "stop: a browser container of this project may still be alive; keeping its views and rootfs",
            { project_id, browsers: browsersLeft },
          );
        }
        viewsHeld = browsersHold || (await sandboxesHoldViews(project_id));
        // A browser Podman lists that holds no lease here outlived a daemon
        // restart: it gets one now (a spare lease, i.e. the container's own,
        // first), so the release below never takes the last lease from
        // under it. Podman can't tell: no lease goes at all.
        const keepEveryLease =
          browsersLeft == null ||
          !(await adoptListedBrowsersLocked(project_id, browsersLeft));
        if (viewsHeld && keepEveryLease) {
          logger.error(
            "stop: a browser of this project may run without a lease here; keeping every rootfs lease",
            { project_id, browsers: browsersLeft },
          );
        } else if (viewsHeld) {
          // A sandbox (or a browser) of this project still runs on the views
          // and the rootfs: only the project container's own rootfs lease
          // goes (never one a sandbox or a browser holds); the last sandbox
          // or browser takes them down (releaseSeparateSandbox,
          // releaseSeparateBrowser), or the next start's proven detach.
          if (
            heldRootfsLeases(project_id) >
            sandboxHolderCount(project_id) + browserHolderCount(project_id)
          ) {
            await unmountRootFs(project_id, { immediate: false });
          }
        } else {
          // Separate runtime uid: the rootfs's idmapped upper is one of the
          // project's views, so the rootfs goes now (no quick-restart
          // reuse), then the views, before their sources are removed below.
          forgetBrowsers(project_id);
          await unmountAllRootFs(project_id, { immediate: true });
          await umountProjectViews(project_id);
        }
      } else {
        forgetBrowsers(project_id);
        await unmountAllRootFs(project_id, { immediate: false });
      }
      if (viewsHeld) {
        // their views stay mounted: empty the dirs they show, keep the dirs
        await emptyDirInPlace(projectSecretsHostPath(project_id)).catch(
          (err) => {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
          },
        );
        await emptyDirInPlace(projectBrowserRunHostPath(project_id)).catch(
          (err) => {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
          },
        );
      } else {
        await cleanupProjectSecretsHostPath(project_id);
        await cleanupProjectBrowserRunHostPath(project_id);
      }
      // Never report a stop whose processes are not known to be gone.
      await cleanupProjectCgroup(project_id).catch((err) => {
        throw Error(`the project container stopped, but ${err.message}`);
      });
    } catch (err) {
      logger.debug("stop", { err });
      throw err;
    }
  } finally {
    stopping.delete(project_id);
  }
}

/*
The ephemeral sandbox runs of a separate host (sandbox-exec.ts useEphemeral)
run on the project's own views and idmapped rootfs, shared with the project
container. Their holders are counted here, in memory, and every change of
the count, like every start and stop, runs under the project's lifecycle
lock, so the start, the stop and the sandboxes see one consistent state:

- a sandbox mounts the views it needs that aren't mounted (the helper refuses
  one that is), takes a rootfs lease and counts itself;
- a stop while sandboxes run takes down nothing they use: it releases only
  the container's own rootfs lease and empties the secrets and browser-run
  dirs in place (their views stay mounted);
- a start while sandboxes run reuses the mounted views (each must still show
  its source) and the rootfs, mounting only what is missing;
- the last sandbox to end, when none of the project's containers is alive
  (the project container included: projectContainersGone, any doubt is
  "alive"), takes down the rootfs (now: its idmapped upper is a view), the
  views and the runtime dirs the stop kept.

The count lives in this daemon only. After a restart it is zero while a
sandbox launched before it may still run (at daemon startup on a separate
host, runtime-uid-monitor.ts removes leftover sandbox containers). Before
taking views down, a stop also asks Podman for live sandbox containers of the
project; a start in that window is refused by its proof that nothing uses
the leftovers. What remains: a stop after a restart, racing a sandbox Podman
doesn't list yet, could take the views from under it. The sandbox then loses
its files; it never gains access to anything.
*/
const sandboxHolders = new Map<string, number>();

/** The sandbox runs holding the project's views now (this daemon's count). */
export function sandboxHolderCount(project_id: string): number {
  return sandboxHolders.get(project_id) ?? 0;
}

// Live sandbox containers of the project, as Podman lists them: for the case
// the in-memory count can't know (a daemon restart). Any doubt answers true.
async function sandboxesHoldViews(project_id: string): Promise<boolean> {
  if (sandboxHolderCount(project_id) > 0) return true;
  try {
    const { stdout } = await podman(
      [
        "ps",
        "--filter",
        `name=^sandbox-${project_id}-`,
        "--format",
        "{{.Names}}|{{.State}}",
      ],
      { timeout: 30 },
    );
    for (const line of `${stdout ?? ""}`.split("\n")) {
      const [name, state] = line.trim().split("|");
      if (!name?.startsWith(`sandbox-${project_id}-`)) continue;
      if (!CONTAINER_STATES_AT_REST.has(`${state ?? ""}`.trim().toLowerCase()))
        return true;
    }
    return false;
  } catch (err) {
    logger.warn("stop: could not list sandbox containers; keeping views", {
      project_id,
      err: `${err}`,
    });
    return true;
  }
}

export interface SeparateSandboxRuntime {
  rootfs: string;
  views: { home: string; scratch?: string };
}

/**
 * A sandbox run's share of the project's views and rootfs (see above):
 * mounts what is missing, takes a rootfs lease and counts the holder. Every
 * successful call must be followed by releaseSeparateSandbox.
 */
export async function acquireSeparateSandbox({
  project_id,
  home,
  scratch,
  image,
  uid,
}: {
  project_id: string;
  home: string;
  // mount scratch's view too (the run's /tmp)
  scratch?: boolean;
  image: string;
  uid: number;
}): Promise<SeparateSandboxRuntime> {
  if (!isValidUUID(project_id)) throw Error("invalid project id");
  return await withProjectLifecycleLock(project_id, async () => {
    const kinds: ProjectViewKind[] = scratch ? ["home", "scratch"] : ["home"];
    const holders = sandboxHolderCount(project_id);
    let mounted = mountedProjectViewKinds(project_id, await readMountinfo());
    const stale: ProjectViewKind[] = [];
    for (const kind of kinds) {
      if (
        mounted.has(kind) &&
        !(await projectViewCurrent(project_id, kind, uid))
      )
        stale.push(kind);
    }
    if (stale.length > 0) {
      // leftovers (a crash, a run before a daemon restart): taken down only
      // with the start's proof that nothing uses them
      if (holders > 0) throw Error(SHARED_VIEW_STALE);
      await detachRootfsLeftovers(project_id, {
        proveUnused: async () => await projectContainersGone(project_id),
        alsoDetach: async () => await umountProjectViews(project_id),
      });
      mounted = new Set();
    }
    const views: Partial<Record<ProjectViewKind, string>> = {};
    try {
      for (const kind of kinds) {
        views[kind] = mounted.has(kind)
          ? projectViewPath(project_id, kind)
          : await mountProjectView({ project_id, kind, uid });
      }
      const lease = async () =>
        await mountRootFs({
          project_id,
          home,
          config: { image },
          idmapUid: uid,
        });
      if (
        holders === 0 &&
        heldRootfsLeases(project_id) === 0 &&
        (await state(project_id, true)) === "running"
      ) {
        // The project's container runs from before a daemon restart, so its
        // start's rootfs lease is not in this daemon: take it again for it
        // (its stop gives it back). Else this run's release would leave no
        // holder, and the rootfs would be detached under the container.
        await lease();
      }
      const rootfs = await lease();
      sandboxHolders.set(project_id, holders + 1);
      return {
        rootfs,
        views: {
          home: views.home!,
          ...(scratch ? { scratch: views.scratch! } : {}),
        },
      };
    } catch (err) {
      if (holders === 0) await takeDownSeparateRuntimeIfUnused(project_id);
      throw err;
    }
  });
}

/** The end of a sandbox run (always, after acquireSeparateSandbox): gives
 * its rootfs lease back; the last one takes the views down if nothing else
 * uses them. Never throws. */
export async function releaseSeparateSandbox(
  project_id: string,
): Promise<void> {
  await withProjectLifecycleLock(project_id, async () => {
    await unmountRootFs(project_id).catch((err) =>
      logger.warn("sandbox: releasing the rootfs failed", {
        project_id,
        err: `${err}`,
      }),
    );
    const holders = Math.max(0, sandboxHolderCount(project_id) - 1);
    if (holders > 0) {
      sandboxHolders.set(project_id, holders);
      return;
    }
    sandboxHolders.delete(project_id);
    await takeDownSeparateRuntimeIfUnused(project_id);
  });
}

// Under the lifecycle lock with no sandbox holder: the rootfs (now: its
// idmapped upper is a view), then the views, then the runtime dirs a stop
// kept for them, only if none of the project's containers is alive.
async function takeDownSeparateRuntimeIfUnused(project_id: string) {
  let gone = false;
  try {
    gone = await projectContainersGone(project_id);
  } catch (err) {
    logger.warn("sandbox: could not prove the project's views unused", {
      project_id,
      err: `${err}`,
    });
  }
  if (!gone) return;
  try {
    // no browser of the project is alive: their leases go with the rest
    forgetBrowsers(project_id);
    await unmountAllRootFs(project_id, { immediate: true });
    await umountViewsIfAny(project_id);
    await cleanupProjectSecretsHostPath(project_id);
    await cleanupProjectBrowserRunHostPath(project_id);
  } catch (err) {
    logger.warn("sandbox: taking down the project's views failed", {
      project_id,
      err: `${err}`,
    });
  }
}

/*
A project's shared browsers on a separate host (project-host
shared-browser-containers.ts) run on the project's idmapped rootfs and its
browser-run view, like a sandbox run, but only while the project runs: they
never mount a view, they need the project's (mounted, current) browser-run
view. Each holds a rootfs lease, recorded here by container name, and
taken, like the run itself, under the project's lifecycle lock, so a stop
can't take the views down between the checks and the run.

A browser's lease is given back only once Podman lists no container of its
name (removed once more if it does): otherwise it is kept, and so are the
views (a stop keeps them while Podman lists a browser of the project, or
can't tell). The next start, or the stop, gives back the leases of browsers
no longer listed; the last holder takes the rootfs and views down when none
of the project's containers is alive.
*/
const browserHolders = new Map<string, Set<string>>();

/*
A held browser is not necessarily a separate one: a stop gives a lease to any
browser Podman lists (adoptListedBrowsersLocked), including one started under
keep-id before the host was switched. Only these are known to run as the
project's separate user, with the pinned runtime: the ones runSeparateBrowser
launched (under the separate launch policy) and the ones proveSeparateBrowser
proved. Adoption at a start, and the profiles handoff, need this, not a lease.
*/
const provenBrowsers = new Map<string, Set<string>>();

function forgetBrowsers(project_id: string): void {
  browserHolders.delete(project_id);
  provenBrowsers.delete(project_id);
}

function forgetBrowser(project_id: string, name: string): void {
  const proven = provenBrowsers.get(project_id);
  proven?.delete(name);
  if (proven?.size === 0) provenBrowsers.delete(project_id);
}

function markBrowserProven(project_id: string, name: string): void {
  const proven = provenBrowsers.get(project_id) ?? new Set<string>();
  proven.add(name);
  provenBrowsers.set(project_id, proven);
}

/** Whether the browser container name holds a lease here AND is known to run
 * as the project's separate user with the pinned runtime (see above). */
export function separateBrowserProven(
  project_id: string,
  name: string,
): boolean {
  return (
    separateBrowserHolds(project_id, name) &&
    (provenBrowsers.get(project_id)?.has(name) ?? false)
  );
}

/** How many browser containers of the project hold a rootfs lease here. */
export function browserHolderCount(project_id: string): number {
  return browserHolders.get(project_id)?.size ?? 0;
}

/** Whether the browser container name holds a lease on the project's
 * rootfs (see above). */
export function separateBrowserHolds(
  project_id: string,
  name: string,
): boolean {
  return browserHolders.get(project_id)?.has(name) ?? false;
}

/** Whether Podman certainly lists no container named name (any failure is
 * no proof). */
async function containerNameUnlisted(name: string): Promise<boolean> {
  try {
    const { stdout } = await podman(
      ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"],
      { timeout: 30 },
    );
    return `${stdout ?? ""}`.trim() === "";
  } catch {
    return false;
  }
}

/** Whether Podman certainly lists a container named name (a failure
 * throws). */
async function containerNameListed(name: string): Promise<boolean> {
  const { stdout } = await podman(
    ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"],
    { timeout: 30 },
  );
  return `${stdout ?? ""}`.split("\n").some((line) => line.trim() === name);
}

/** A browser container is gone: unlisted, or removed once more and then
 * unlisted. */
export async function browserContainerGone(name: string): Promise<boolean> {
  if (await containerNameUnlisted(name)) return true;
  await podman(["rm", "--force", "-t", "0", name], { timeout: 60 }).catch(
    (err) =>
      logger.warn("could not remove a browser container", {
        name,
        err: `${err}`,
      }),
  );
  return await containerNameUnlisted(name);
}

// Under the lifecycle lock: each of names (browsers Podman lists) that
// holds no lease here gets one, a spare lease first (one no sandbox or
// browser holds: the project container's own), else a new one on the
// mounted rootfs. Resolves false if one could not get a lease.
async function adoptListedBrowsersLocked(
  project_id: string,
  names: string[],
): Promise<boolean> {
  let spare =
    heldRootfsLeases(project_id) -
    sandboxHolderCount(project_id) -
    browserHolderCount(project_id);
  for (const name of names) {
    if (separateBrowserHolds(project_id, name)) continue;
    if (spare > 0) {
      spare -= 1;
    } else if (!(await retainRootfsLease(project_id))) {
      return false;
    }
    const held = browserHolders.get(project_id) ?? new Set<string>();
    held.add(name);
    browserHolders.set(project_id, held);
    // a lease, not a proof: a start proves it before using it
    forgetBrowser(project_id, name);
    logger.warn("browser: adopted a running browser's rootfs lease", {
      project_id,
      name,
    });
  }
  return true;
}

/** Why a running browser was not adopted at a start: it was not shown to run
 * as the project's separate user with the pinned runtime. */
export class BrowserNotSeparateError extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = "BrowserNotSeparateError";
  }
}

export type BrowserProof =
  | { proven: true }
  | { proven: false | "unknown"; reason: string };

export interface BrowserProofDeps {
  // podman inspect of the container: "running|init pid|conmon pid"
  inspect(name: string): Promise<string>;
  // the post-start check (oci-runtime.ts checkStartedRuntime): conmon, the
  // init's parent, was told to run exactly the pinned runtime P
  checkRuntime(c: {
    init_pid: number;
    conmon_pid: number;
    container_name: string;
  }): Promise<LastStart>;
  // the init's start time (binds the pid across the reads)
  startTime(pid: number): Promise<string | undefined>;
  // /proc/PID/uid_map or gid_map, as the daemon reads it (host ids outside)
  readIdMap(pid: number, which: "uid_map" | "gid_map"): Promise<string>;
  runtimeUid: number;
  runtimeGid: number;
}

export const REAL_BROWSER_PROOF_DEPS = (): BrowserProofDeps => ({
  inspect: async (name) =>
    `${
      (
        await podman(
          [
            "inspect",
            "--format",
            "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}",
            name,
          ],
          { timeout: 30 },
        )
      ).stdout ?? ""
    }`.trim(),
  checkRuntime: async (c) =>
    await checkStartedRuntime({ ...c, deps: REAL_POST_START_DEPS() }),
  startTime: async (pid) => (await readProcSnapshot(pid))?.starttime,
  readIdMap: async (pid, which) =>
    await readFile(`/proc/${pid}/${which}`, "utf8"),
  runtimeUid: process.getuid?.() ?? -1,
  runtimeGid: process.getgid?.() ?? -1,
});

// The host id that container id maps to in extents, if any.
function mapsTo(extents: MapExtent[], id: number): number | undefined {
  const e = extents.find((x) => id >= x.inside && id < x.inside + x.length);
  return e == null ? undefined : e.outside + (id - e.inside);
}

// Whether any container id maps to host id.
function reaches(extents: MapExtent[], hostId: number): boolean {
  return extents.some(
    (x) => hostId >= x.outside && hostId < x.outside + x.length,
  );
}

/**
 * Prove that a running browser container runs as the project's separate
 * user (uid/gid: its host ids) with the pinned runtime P:
 * - conmon, the init's parent, runs exactly P (the post-start check,
 *   judgeConmonArgv: the full path, never the basename), and
 * - the init's user namespace maps the project user (container id
 *   DEFAULT_PROJECT_RUNTIME_UID/GID) to uid/gid, and maps no container id to
 *   the runtime user's own uid/gid (keep-id maps the project user to it).
 * The init's start time binds every read to one process. Anything that can't
 * be read or told is "unknown", never proven.
 */
export async function proveSeparateBrowser(
  { name, uid, gid }: { name: string; uid: number; gid: number },
  deps: BrowserProofDeps = REAL_BROWSER_PROOF_DEPS(),
): Promise<BrowserProof> {
  const unknown = (reason: string): BrowserProof => ({
    proven: "unknown",
    reason,
  });
  let inspected: string;
  try {
    inspected = await deps.inspect(name);
  } catch {
    return unknown("inspect-failed");
  }
  const [running, initText, conmonText] = inspected.split("|");
  if (running !== "true") return unknown(`inspect-running:${running ?? ""}`);
  const init_pid = Number(initText);
  const conmon_pid = Number(conmonText);
  if (
    !Number.isInteger(init_pid) ||
    init_pid <= 1 ||
    !Number.isInteger(conmon_pid) ||
    conmon_pid <= 1
  ) {
    return unknown("inspect-pids");
  }
  let runtime: LastStart;
  try {
    runtime = await deps.checkRuntime({
      init_pid,
      conmon_pid,
      container_name: name,
    });
  } catch {
    return unknown("runtime-check-failed");
  }
  if (runtime.matched === false)
    return { proven: false, reason: `runtime:${runtime.reason ?? ""}` };
  if (runtime.matched !== true)
    return unknown(`runtime:${runtime.reason ?? ""}`);
  let uidMap: MapExtent[] | undefined;
  let gidMap: MapExtent[] | undefined;
  try {
    const before = await deps.startTime(init_pid);
    uidMap = parseIdMap(await deps.readIdMap(init_pid, "uid_map"));
    gidMap = parseIdMap(await deps.readIdMap(init_pid, "gid_map"));
    const after = await deps.startTime(init_pid);
    if (
      before == null ||
      before !== after ||
      (runtime.init_starttime != null && before !== runtime.init_starttime)
    ) {
      return unknown("init-reused");
    }
  } catch {
    return unknown("id-map-unreadable");
  }
  if (uidMap == null || gidMap == null) return unknown("id-map-unparsed");
  if (mapsTo(uidMap, DEFAULT_PROJECT_RUNTIME_UID) !== uid)
    return { proven: false, reason: "uid_map:project-user" };
  if (mapsTo(gidMap, DEFAULT_PROJECT_RUNTIME_GID) !== gid)
    return { proven: false, reason: "gid_map:project-group" };
  if (deps.runtimeUid < 0 || deps.runtimeGid < 0) return unknown("runtime-ids");
  if (reaches(uidMap, deps.runtimeUid))
    return { proven: false, reason: "uid_map:runtime-user" };
  if (reaches(gidMap, deps.runtimeGid))
    return { proven: false, reason: "gid_map:runtime-group" };
  return { proven: true };
}

/**
 * A browser container found running at a start that is not known here to be
 * separate (it outlived a daemon restart, or a stop gave it a lease): under
 * the project's lifecycle lock, only if the project still runs with its
 * browser-run view current for uid and Podman lists the browser (else, or if
 * that can't be told, false), it must be proven to run as the project's
 * separate user with the pinned runtime (proveSeparateBrowser). Proven: it
 * gets a rootfs lease (unless it holds one) and true. Not proven, or unknown:
 * it is removed (its lease, if any, goes back once it is proven gone) and the
 * start is refused (BrowserNotSeparateError), also when the removal can't be
 * proven.
 */
export async function adoptSeparateBrowser({
  project_id,
  name,
  home,
  image,
  uid,
  gid,
  proofDeps,
}: {
  project_id: string;
  name: string;
  home: string;
  image: string;
  uid: number;
  gid: number;
  proofDeps?: BrowserProofDeps;
}): Promise<boolean> {
  if (!isValidUUID(project_id)) throw Error("invalid project id");
  return await withProjectLifecycleLock(project_id, async () => {
    if (separateBrowserProven(project_id, name)) return true;
    // Seen running before this lock: a stop may have taken the browser, the
    // project and its views down since. Checked again here; anything not
    // certain takes no lease.
    try {
      if ((await state(project_id, true)) !== "running") return false;
      if (!(await projectViewCurrent(project_id, "browser-run", uid)))
        return false;
      if (!(await containerNameListed(name))) return false;
    } catch (err) {
      logger.warn("browser: could not check a running browser to adopt", {
        project_id,
        name,
        err: `${err}`,
      });
      return false;
    }
    let proof: BrowserProof;
    try {
      proof = await proveSeparateBrowser({ name, uid, gid }, proofDeps);
    } catch (err) {
      proof = { proven: "unknown", reason: `proof-failed:${err}` };
    }
    if (proof.proven !== true) {
      logger.error(
        "browser: a running browser is not shown to run as the project's separate user with the pinned runtime; removing it",
        { project_id, name, proven: proof.proven, reason: proof.reason },
      );
      let gone = false;
      try {
        gone = separateBrowserHolds(project_id, name)
          ? await releaseBrowserLocked(project_id, name)
          : await browserContainerGone(name);
      } catch (err) {
        logger.error("browser: removing an unproven browser failed", {
          project_id,
          name,
          err: `${err}`,
        });
        gone = false;
      }
      throw new BrowserNotSeparateError(
        gone
          ? "this project's browser was not running as the project's own user; it was removed: start it again"
          : "this project's browser is not shown to run as the project's own user and could not be removed; try again later",
        proof.reason,
      );
    }
    if (!separateBrowserHolds(project_id, name))
      await takeBrowserLeaseLocked({ project_id, name, home, image, uid });
    markBrowserProven(project_id, name);
    return true;
  });
}

// Under the lifecycle lock: a rootfs lease for the browser name (and, when
// this daemon holds none, first one for the project's container, which then
// runs from before a daemon restart), recorded for name.
async function takeBrowserLeaseLocked({
  project_id,
  name,
  home,
  image,
  uid,
}: {
  project_id: string;
  name: string;
  home: string;
  image: string;
  uid: number;
}): Promise<string> {
  const lease = async () =>
    await mountRootFs({
      project_id,
      home,
      config: { image },
      idmapUid: uid,
    });
  if (
    sandboxHolderCount(project_id) === 0 &&
    browserHolderCount(project_id) === 0 &&
    heldRootfsLeases(project_id) === 0
  ) {
    // The project's container runs from before a daemon restart, so its
    // start's rootfs lease is not in this daemon: take it again for it (its
    // stop gives it back), as a sandbox run does.
    await lease();
  }
  const rootfs = await lease();
  const held = browserHolders.get(project_id) ?? new Set<string>();
  held.add(name);
  browserHolders.set(project_id, held);
  return rootfs;
}

/**
 * Run a project's browser container on a separate host (see above): under
 * the project's lifecycle lock, refused unless the project is running with
 * its browser-run view mounted and current for uid, it takes a lease on the
 * project's idmapped rootfs for the container name and calls launch, which
 * runs the container. If launch throws, the lease goes back only once the
 * container is proven gone.
 */
export async function runSeparateBrowser<T>(
  {
    project_id,
    name,
    home,
    image,
    uid,
  }: {
    project_id: string;
    name: string;
    home: string;
    image: string;
    uid: number;
  },
  launch: (share: { rootfs: string; browserRun: string }) => Promise<T>,
): Promise<T> {
  if (!isValidUUID(project_id)) throw Error("invalid project id");
  return await withProjectLifecycleLock(project_id, async () => {
    if ((await state(project_id, true)) !== "running") {
      throw Error("this project is not running: start it, then its browser");
    }
    if (!(await projectViewCurrent(project_id, "browser-run", uid))) {
      throw Error(
        "this project's browser directory is not mounted for its runtime user: restart the project",
      );
    }
    if (separateBrowserHolds(project_id, name)) {
      // an earlier container of this name not proven gone
      if (!(await releaseBrowserLocked(project_id, name))) {
        throw Error(
          "an earlier browser container of this name may still be running; try again later",
        );
      }
    }
    const rootfs = await takeBrowserLeaseLocked({
      project_id,
      name,
      home,
      image,
      uid,
    });
    let result: T;
    try {
      result = await launch({
        rootfs,
        browserRun: projectViewPath(project_id, "browser-run"),
      });
    } catch (err) {
      // never proven: a failed launch whose removal can't be proven keeps
      // its lease (released once gone) but no proof, so the next start of
      // this name proves it (adoptSeparateBrowser) or refuses
      await releaseBrowserLocked(project_id, name);
      throw err;
    }
    // launched (under the lock, with the separate launch policy): separate
    // by construction
    markBrowserProven(project_id, name);
    return result;
  });
}

/**
 * The end of a browser container on a separate host: its rootfs lease goes
 * back once Podman lists no container of its name; resolves false (the lease
 * is kept, and logged) if that can't be proven. Never throws.
 */
export async function releaseSeparateBrowser(
  project_id: string,
  name: string,
): Promise<boolean> {
  if (!isValidUUID(project_id)) return false;
  return await withProjectLifecycleLock(
    project_id,
    async () => await releaseBrowserLocked(project_id, name),
  );
}

// Under the lifecycle lock.
async function releaseBrowserLocked(
  project_id: string,
  name: string,
): Promise<boolean> {
  const held = browserHolders.get(project_id);
  if (!held?.has(name)) return true;
  if (!(await browserContainerGone(name))) {
    logger.error(
      "browser: the container may still be alive; keeping its rootfs lease",
      { project_id, name },
    );
    return false;
  }
  held.delete(name);
  forgetBrowser(project_id, name);
  if (held.size === 0) browserHolders.delete(project_id);
  await unmountRootFs(project_id).catch((err) =>
    logger.warn("browser: releasing the rootfs failed", {
      project_id,
      err: `${err}`,
    }),
  );
  if (
    sandboxHolderCount(project_id) === 0 &&
    browserHolderCount(project_id) === 0 &&
    heldRootfsLeases(project_id) === 0
  ) {
    // the last holder of a stopped project's views and rootfs (the stop kept
    // them for this browser): down, if none of its containers is alive
    await takeDownSeparateRuntimeIfUnused(project_id);
  }
  return true;
}

// Under the lifecycle lock: the leases of the project's browsers Podman no
// longer lists go back. listed: the names a stop just found still listed, or
// "unknown" (it couldn't tell: nothing goes back), or "check" (each recorded
// browser is looked up).
async function releaseGoneBrowserLeases(
  project_id: string,
  listed: string[] | "unknown" | "check",
): Promise<void> {
  const held = browserHolders.get(project_id);
  if (held == null || listed === "unknown") return;
  for (const name of [...held]) {
    const gone =
      listed === "check"
        ? await containerNameUnlisted(name)
        : !listed.includes(name);
    if (!gone) continue;
    held.delete(name);
    forgetBrowser(project_id, name);
    await unmountRootFs(project_id, { immediate: false }).catch((err) =>
      logger.warn("browser: releasing the rootfs failed", {
        project_id,
        err: `${err}`,
      }),
    );
  }
  if (held.size === 0) browserHolders.delete(project_id);
}

export async function state(
  project_id: string,
  ignoreCache = false,
): Promise<ProjectState> {
  if (!ignoreCache) {
    if (starting.has(project_id)) {
      return "starting";
    }
    if (stopping.has(project_id)) {
      return "stopping";
    }
  }
  const { stdout } = await podman([
    "ps",
    "--filter",
    `name=${projectContainerName(project_id)}`,
    "--filter",
    "label=role=project",
    "--format",
    "{{.Names}} {{.State}}",
  ]);
  const output: { [name: string]: string } = {};
  for (const x of stdout.trim().split("\n")) {
    const v = x.split(" ");
    if (v.length < 2) continue;
    output[v[0]] = v[1].trim();
  }
  if (output[projectContainerName(project_id)] == "running") {
    return "running";
  }
  if ((await getConmonContainer(projectContainerName(project_id))) != null) {
    logger.debug(
      "state: podman did not report a live project container; treating it as running via conmon fallback",
      { project_id },
    );
    return "running";
  }
  if (Object.keys(output).length > 0 && STOP_ON_STATUS_ERROR) {
    // broken half-way state -- stop it asap
    await stop({ project_id, force: true });
  }
  return "opened";
}

export async function status({ project_id, localPath }) {
  if (!isValidUUID(project_id)) {
    throw Error("status: project_id must be valid");
  }
  logger.debug("status", { project_id });
  const s = await state(project_id);
  let publicKey: string | undefined = undefined;
  let error: string | undefined = undefined;
  try {
    const { home } = await localPath({ project_id, ensure: false });
    publicKey = await readFile(join(home, SSH_IDENTITY_FILE + ".pub"), "utf8");
  } catch (err) {
    if (s != "opened") {
      error = `unable to read ssh public key of project -- ${err}`;
    }
  }
  if (error) {
    logger.debug("WARNING ", { project_id, error });
  }
  return {
    state: s,
    publicKey,
    error,
  };
}

export async function getAll(): Promise<string[]> {
  const { stdout } = await podman([
    "ps",
    "--filter",
    "label=role=project",
    "--format",
    '{{ index .Labels "project_id" }}',
  ]);
  return stdout
    .split("\n")
    .map((x) => x.trim())
    .filter((x) => x.length == 36)
    .concat(
      [...(await getConmonContainerProcesses()).values()]
        .map((x) => x.project_id)
        .filter((x): x is string => x != null && x.length === 36),
    )
    .filter((project_id, i, arr) => arr.indexOf(project_id) === i);
}

async function stopAll(force) {
  const v: any[] = [];
  for (const project_id of await getAll()) {
    logger.debug(`killing project_id=${project_id}`);
    v.push(stop({ project_id, force }));
  }
  await Promise.all(v);
}

/**
 * If the image name is unqualified, prepend "docker.io/".
 * Otherwise, return it unchanged.  We do this so that we
 * don't have to modify the configuration of podman at all,
 * and ALSO to keep things as canonical as possible.
 */
function isQualified(name) {
  const firstSlash = name.indexOf("/");
  if (firstSlash === -1) return false; // no slash => unqualified
  const first = name.slice(0, firstSlash);
  return first === "localhost" || first.includes(".") || first.includes(":");
}

function normalizeImageName(name) {
  return isQualified(name) ? name : `docker.io/${name}`;
}

export function getImage(config?: Configuration): string {
  const image = config?.image?.trim();
  return normalizeImageName(image ? image : DEFAULT_PROJECT_IMAGE);
}

// Placeholder: saving is a no-op now that sync sidecars are gone.
export async function save(_opts: {
  project_id: string;
  rootfs?: boolean;
  home?: boolean;
}): Promise<void> {
  return;
}
