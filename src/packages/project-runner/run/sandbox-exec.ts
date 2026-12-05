import { randomBytes } from "node:crypto";
import getLogger from "@cocalc/backend/logger";
import { argsJoin } from "@cocalc/util/args";
import {
  CLI_CONNECTOR_BIN_ENV,
  CLI_CONNECTOR_PATH_LINE,
} from "@cocalc/util/ai/cli-connectors";
import { localPath } from "./filesystem";
import { getImageNamePath, mount as mountRootFs, unmount } from "./rootfs";
import { readFile } from "fs/promises";
import {
  acquireSeparateSandbox,
  containerConatHostArgs,
  getImage,
  networkArgument,
  podmanRuntimeArgs,
  projectPoolPodmanLauncher,
  releaseSeparateSandbox,
  resolveSharedScratchMount,
  separateIdentityForStart,
  type SeparateSandboxRuntime,
} from "./podman";
import { execFilePodman, mountArg } from "@cocalc/backend/podman";
import type { PodmanLaunchPolicy } from "@cocalc/backend/podman/launch-policy";
import {
  execLaunchPolicy,
  hostRuntimeUidMode,
  policyRuntimeArgs,
  sandboxLaunchPolicy,
} from "./podman-launch";
import { requireOciRuntimeForStart } from "./oci-runtime";
import {
  checkRunDir,
  handOffRunDir,
  removeHandedOffRunDir,
} from "./sandbox-handoff";
import { checkDaemonStateAfterSeparateStart } from "./runtime-hardening";
import { getEnvironment } from "./env";
import { join } from "node:path";
import { getCoCalcMounts } from "./mounts";
import {
  MANAGED_SANDBOX_COMMAND_SUPERVISOR,
  SANDBOX_COMMAND_SUPERVISOR,
} from "./sandbox-command-supervisor";
import { runContainedSandboxCommand } from "./sandbox-command-containment";
import {
  DEFAULT_PROJECT_RUNTIME_GID,
  DEFAULT_PROJECT_RUNTIME_HOME,
  DEFAULT_PROJECT_RUNTIME_UID,
  DEFAULT_PROJECT_RUNTIME_USER,
  projectRuntimeHomeRelativePath,
} from "@cocalc/util/project-runtime";

export interface SandboxExecOptions {
  project_id: string;
  script: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Stream output without execFile's lifetime output buffer. Requires a lease. */
  onOutput?: (stream: "stdout" | "stderr", data: string) => void;
  /** Internal trusted-runtime notification; may arrive after an uncertain exit. */
  onCleanupConfirmed?: () => void;
  /**
   * When true, start a fresh one-off container instead of exec'ing into the
   * existing project container. This is useful when the main container is not
   * running or when we want to mount the workspace at a different host path
   * (e.g., to avoid path rewriting).
   * NOTE: the project must have been run at least once on the project host
   * or we don't have sufficient information to run it and there will be an error.
   */
  useEphemeral?: boolean;

  /** Optionally disable network for ephemeral runs */
  noNetwork?: boolean;
  /**
   * Run this program and arguments instead of `/bin/bash -lc script`, so no
   * shell startup file in the project runs first. Ephemeral runs only.
   */
  argv?: string[];
  /**
   * Ephemeral runs only: use this image (from a trusted record) instead of
   * the image name stored in the project's home.
   */
  image?: string;
  /**
   * Ephemeral runs only: more bind mounts, e.g. a run's credentials. handoff
   * marks a private directory the daemon made for this run only: on a
   * separate host it is given to the run's ids before the run and removed
   * after it (sandbox-handoff.ts), and only such read-only mounts are
   * allowed there. On a keep-id host the flag changes nothing.
   */
  extraMounts?: {
    source: string;
    target: string;
    readOnly?: boolean;
    handoff?: boolean;
  }[];
  /**
   * Ephemeral runs only: empty in-memory directories over these paths; "/tmp"
   * replaces the project's scratch mount.
   */
  tmpfs?: string[];
  /** Ephemeral runs only: no sudo or setuid, like agent commands. */
  noNewPrivileges?: boolean;
  /** Ephemeral runs only: directories put first on the environment's PATH. */
  pathPrefix?: string[];
}

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal?: string;
  /** False means the trusted runtime could not confirm an empty job scope. */
  cleanupConfirmed?: boolean;
}

const logger = getLogger("project-runner:sandbox-exec");

// this will fail if never run on this project host, as documented above.
async function getContainerImage(home: string): Promise<string> {
  return (await readFile(getImageNamePath(home))).toString().trim();
}

/**
 * Run a shell script inside an existing project container.
 *
 * This mirrors the behavior of the container executor used by ACP:
 * - By default executes inside `project-${project_id}` with podman exec.
 * - When useEphemeral is true, starts a one-off container (podman run --rm)
 *   using the same image as the project container.
 * - Uses /bin/bash -lc to run the provided script
 * - Allows a custom cwd inside the container
 * - Captures stdout/stderr/exit code
 *
 * Note: Environment is not propagated from the host; callers should expand any
 * needed env directly into the script if required.
 */
/**
 * The script as run by `bash -lc`. The login shell's profile runs first and
 * may put its own directories before the CLI connector wrappers on PATH;
 * with a connector, the script puts them first again.
 */
export function sandboxShellScript(
  script: string,
  env?: Record<string, string>,
): string {
  return env?.[CLI_CONNECTOR_BIN_ENV]
    ? `${CLI_CONNECTOR_PATH_LINE}\n${script}`
    : script;
}

export async function sandboxExec({
  project_id,
  script: requestedScript,
  cwd,
  env: extraEnv,
  timeoutMs,
  maxOutputBytes,
  useEphemeral,
  noNetwork,
  signal,
  onOutput,
  onCleanupConfirmed,
  argv,
  image: imageOverride,
  extraMounts,
  tmpfs,
  noNewPrivileges,
  pathPrefix,
}: SandboxExecOptions): Promise<SandboxExecResult> {
  if (argv && (!useEphemeral || signal || argv.length === 0))
    throw Error("argv requires a plain ephemeral run");
  if (
    !useEphemeral &&
    (imageOverride != null ||
      extraMounts?.length ||
      tmpfs?.length ||
      noNewPrivileges ||
      pathPrefix?.length)
  )
    throw Error("these options require an ephemeral run");
  if (onOutput && !signal)
    throw Error("Streaming sandbox execution requires a lease");
  if (onOutput && useEphemeral)
    throw Error("Managed commands require the existing project container");
  if (extraEnv?.COCALC_MANAGED_JOB_SCOPE !== undefined)
    throw Error("Managed job scope is reserved for the trusted runtime");
  const script = sandboxShellScript(requestedScript, extraEnv);
  // On a separate host the ephemeral run gets the project's own ids, views
  // and rootfs (separateRun below); its policy comes from the identity the
  // project's start computes. Only private run directories handed to it may
  // be mounted besides (refused here, before any podman call).
  const separate = useEphemeral && hostRuntimeUidMode().state === "separate";
  if (separate) {
    for (const mount of extraMounts ?? []) {
      if (!mount.handoff || !mount.readOnly)
        throw Error(
          "on this host a sandbox run mounts only its own read-only run directories",
        );
    }
  }
  // The launch gate: the ephemeral sidecar on a keep-id host gets today's
  // side policy; an invalid mode refuses it (no podman call at all). An exec
  // into the project's own container runs under that container's map (on a
  // separate host, the separate one), so it is allowed in every valid mode.
  let launchPolicy: PodmanLaunchPolicy | undefined = useEphemeral
    ? separate
      ? undefined
      : sandboxLaunchPolicy(undefined)
    : execLaunchPolicy(`project-${project_id}`, {
        userArgs: [
          "-u",
          `${DEFAULT_PROJECT_RUNTIME_UID}:${DEFAULT_PROJECT_RUNTIME_GID}`,
        ],
      });
  if (onOutput && signal?.aborted)
    return { stdout: "", stderr: "", code: 130, cleanupConfirmed: true };
  signal?.throwIfAborted();
  logger.debug("sandboxExec", {
    project_id,
    useEphemeral,
    cwd,
    script: requestedScript,
    timeoutMs,
  });
  const args: string[] = [];
  const HOME = DEFAULT_PROJECT_RUNTIME_HOME;
  const normalizeRuntimePath = (value?: string): string | undefined => {
    if (!value?.startsWith("/")) return value;
    const runtimeRelative = projectRuntimeHomeRelativePath(value);
    if (runtimeRelative != null) {
      return runtimeRelative ? join(HOME, runtimeRelative) : HOME;
    }
    return value;
  };
  const getWorkdir = () => {
    const normalized = normalizeRuntimePath(cwd);
    if (normalized?.startsWith("/")) {
      return normalized;
    } else {
      return normalized ? join(HOME, normalized) : HOME;
    }
  };

  // The podman client was killed (at its deadline, or for printing more
  // than maxBuffer): its container may live on, and --rm never runs.
  let clientKilled = false;
  const runPodman = async (
    args: string[],
    launcher?: ReturnType<typeof projectPoolPodmanLauncher>,
  ): Promise<SandboxExecResult> => {
    if (onOutput && signal) {
      return runContainedSandboxCommand({
        project_id,
        args,
        policy: launchPolicy!,
        signal,
        timeoutMs: timeoutMs ?? 3_600_000,
        onOutput,
        onCleanupConfirmed,
      });
    }
    return await new Promise((resolve) => {
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const stop = () => child.stdin?.end();
      const child = execFilePodman(
        args,
        {
          launcher,
          policy: launchPolicy,
          // OCI runtimes call getcwd before entering the container.  Never
          // inherit a deployment or project directory that may have been
          // replaced, unmounted, or made inaccessible while the host stays up.
          cwd: "/",
          timeout: signal ? (timeoutMs ?? 120_000) + 10_000 : timeoutMs,
          maxBuffer: Math.max(1024, maxOutputBytes ?? 10 * 1024 * 1024),
          killSignal: "SIGKILL",
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (error: any, stdout?: string, stderr?: string) => {
          clearInterval(heartbeat);
          clearTimeout(deadline);
          signal?.removeEventListener("abort", stop);
          if (error) {
            if (
              error.killed ||
              error.signal === "SIGKILL" ||
              error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            )
              clientKilled = true;
            resolve({
              stdout: stdout ?? "",
              stderr: stderr ?? error?.message ?? "",
              code: typeof error?.code === "number" ? error.code : null,
              signal: error?.signal,
            });
          } else {
            resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
          }
        },
      );
      if (signal) {
        child.stdin?.on("error", () => {});
        heartbeat = setInterval(() => {
          if (!child.stdin?.destroyed && !child.stdin?.writableEnded)
            child.stdin?.write(".\n");
        }, 1000);
        deadline = setTimeout(stop, timeoutMs ?? 120_000);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      }
    });
  };

  let rootfs: string | undefined;
  // The one-off container's name, to remove it if its run is killed.
  let containerName: string | undefined;
  // separate: the run's share of the project's views and rootfs, and the
  // run directories handed to its ids
  let separateRuntime: SeparateSandboxRuntime | undefined;
  const handedOff: string[] = [];
  try {
    if (useEphemeral && separate) {
      const { home, scratch } = await localPath({ project_id });
      const image =
        imageOverride != null
          ? getImage({ image: imageOverride })
          : await getContainerImage(home);
      const env = await getEnvironment({ project_id, HOME, image });
      // The identity the project's start computes: the same map, and the
      // same checks of the project's view sources.
      const identity = await separateIdentityForStart({
        project_id,
        home,
        scratch,
        sharedScratch: (await resolveSharedScratchMount())?.source,
      });
      // the pinned OCI runtime, checked as before a project start
      await requireOciRuntimeForStart(project_id, { mode: "separate" });
      launchPolicy = sandboxLaunchPolicy(identity);
      if (identity.mode !== "separate") throw Error("unreachable");
      const scratchTmp = !!scratch && !tmpfs?.includes("/tmp");
      separateRuntime = await acquireSeparateSandbox({
        project_id,
        home,
        scratch: scratchTmp,
        image,
        uid: identity.uid,
      });
      for (const mount of extraMounts ?? []) {
        // only a private run directory of the daemon is ever removed after
        await checkRunDir(mount.source);
        handedOff.push(mount.source);
        await handOffRunDir(mount.source, {
          uid: identity.uid,
          gid: identity.gid,
          innerUid: identity.innerUid!,
          innerGid: identity.innerGid!,
        });
      }
      args.push(
        "run",
        ...policyRuntimeArgs(launchPolicy)!,
        "--cgroups=disabled",
        "--rm",
        "-i",
      );
      args.push(...launchPolicy.usernsArgs);
      if (!noNetwork) {
        const network = networkArgument();
        args.push(network);
        args.push(...(await containerConatHostArgs(network, env)));
      }
      args.push("--workdir", getWorkdir());
      if (pathPrefix?.length)
        env.PATH = [...pathPrefix, env.PATH].filter(Boolean).join(":");
      for (const key in env) {
        args.push("-e", `${key}=${env[key]}`);
      }
      for (const [key, value] of Object.entries(extraEnv ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          throw Error("Invalid sandbox environment key");
        args.push("-e", `${key}=${value}`);
      }
      // the project's views, never the raw dirs
      args.push(mountArg({ source: separateRuntime.views.home, target: HOME }));
      if (scratchTmp) {
        args.push(
          mountArg({ source: separateRuntime.views.scratch!, target: "/tmp" }),
        );
      }
      for (const path of tmpfs ?? []) {
        if (!path.startsWith("/") || /[,:\s]/.test(path))
          throw Error("Invalid sandbox tmpfs path");
        args.push("--tmpfs", path);
      }
      for (const mount of extraMounts ?? []) {
        args.push(
          mountArg({
            source: mount.source,
            target: mount.target,
            readOnly: true,
          }),
        );
      }
      if (noNewPrivileges) args.push("--security-opt=no-new-privileges");
      const mounts = getCoCalcMounts();
      for (const path in mounts) {
        args.push(
          mountArg({ source: path, target: mounts[path], readOnly: true }),
        );
      }
      containerName = `sandbox-${project_id}-${Date.now()}-${randomBytes(4).toString("hex")}`;
      args.push("--name", containerName);
      args.push("--rootfs", separateRuntime.rootfs);
      args.push(
        ...(argv
          ? argv
          : signal
            ? [
                "/opt/cocalc/bin/node",
                "-e",
                SANDBOX_COMMAND_SUPERVISOR,
                "--",
                script,
              ]
            : ["/bin/bash", "-lc", script]),
      );
    } else if (useEphemeral) {
      const { home, scratch } = await localPath({
        project_id,
      });
      // Never the project's choice for platform runs: neither the image file
      // in its home nor its configured (possibly arbitrary) RootFS image.
      const image =
        imageOverride != null
          ? getImage({ image: imageOverride })
          : await getContainerImage(home);
      const env = await getEnvironment({
        project_id,
        HOME,
        image,
      });

      // Build a one-off container run.
      args.push(
        "run",
        ...(await podmanRuntimeArgs()),
        "--cgroups=disabled",
        "--rm",
        "-i",
      );
      // Match the main project runtime so sudo and setuid helpers behave the
      // same way in ephemeral sidecars.
      args.push(...launchPolicy!.usernsArgs);
      // execFile timeout still applies; podman itself doesn't have a timeout flag.
      if (!noNetwork) {
        const network = networkArgument();
        args.push(network);
        // Like the project container: the project's own API relay and conat
        // are on the host, under the host.containers.internal alias.
        args.push(...(await containerConatHostArgs(network, env)));
      }
      args.push("--workdir", getWorkdir());

      if (pathPrefix?.length)
        env.PATH = [...pathPrefix, env.PATH].filter(Boolean).join(":");
      for (const key in env) {
        args.push("-e", `${key}=${env[key]}`);
      }
      for (const [key, value] of Object.entries(extraEnv ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          throw Error("Invalid sandbox environment key");
        args.push("-e", `${key}=${value}`);
      }

      args.push(mountArg({ source: home, target: HOME }));
      if (scratch && !tmpfs?.includes("/tmp")) {
        args.push(mountArg({ source: scratch, target: "/tmp" }));
      }
      for (const path of tmpfs ?? []) {
        if (!path.startsWith("/") || /[,:\s]/.test(path))
          throw Error("Invalid sandbox tmpfs path");
        args.push("--tmpfs", path);
      }
      for (const mount of extraMounts ?? []) {
        args.push(
          mountArg({
            source: mount.source,
            target: mount.target,
            readOnly: mount.readOnly,
          }),
        );
      }
      if (noNewPrivileges) args.push("--security-opt=no-new-privileges");
      const mounts = getCoCalcMounts();
      for (const path in mounts) {
        args.push(
          mountArg({ source: path, target: mounts[path], readOnly: true }),
        );
      }

      // Named for easier debugging. Unique even for runs started in the same
      // millisecond (several sensors of a project fall due on one tick), as
      // a name already in use makes podman refuse the run.
      containerName = `sandbox-${project_id}-${Date.now()}-${randomBytes(4).toString("hex")}`;
      args.push("--name", containerName);

      rootfs = await mountRootFs({ project_id, home, config: { image } });
      args.push("--rootfs", rootfs);
      args.push(
        ...(argv
          ? argv
          : signal
            ? [
                "/opt/cocalc/bin/node",
                "-e",
                SANDBOX_COMMAND_SUPERVISOR,
                "--",
                script,
              ]
            : ["/bin/bash", "-lc", script]),
      );
    } else {
      args.push(
        "exec",
        "-i",
        "-u",
        `${DEFAULT_PROJECT_RUNTIME_UID}:${DEFAULT_PROJECT_RUNTIME_GID}`,
        "-e",
        `HOME=${HOME}`,
        "-e",
        `USER=${DEFAULT_PROJECT_RUNTIME_USER}`,
        "-e",
        `LOGNAME=${DEFAULT_PROJECT_RUNTIME_USER}`,
      );
      for (const [key, value] of Object.entries(extraEnv ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          throw Error("Invalid sandbox environment key");
        args.push("-e", `${key}=${value}`);
      }
      args.push(
        "--workdir",
        getWorkdir(),
        `project-${project_id}`,
        ...(signal
          ? [
              "/opt/cocalc/bin/node",
              "-e",
              onOutput
                ? MANAGED_SANDBOX_COMMAND_SUPERVISOR
                : SANDBOX_COMMAND_SUPERVISOR,
              "--",
              script,
            ]
          : ["/bin/bash", "-lc", script]),
      );
    }

    logger.debug("podman", argsJoin(args));
    // With Podman cgroups disabled, exec processes inherit the caller's
    // cgroup. Admit both run and exec launchers so no project command escapes.
    const result = await runPodman(args, projectPoolPodmanLauncher(project_id));
    if (containerName && clientKilled) await removeContainer(containerName);
    if (separateRuntime) {
      // Podman relaxes the parents of the paths it's given; the daemon's
      // state must stay private (reported, restored), as after a start.
      await checkDaemonStateAfterSeparateStart().catch((err) =>
        logger.warn("sandbox: daemon state check failed", { err: `${err}` }),
      );
    }
    return result;
  } finally {
    for (const dir of handedOff) {
      await removeHandedOffRunDir(dir).catch((err) =>
        logger.warn("sandbox: could not remove a handed-over run directory", {
          dir,
          err: `${err}`,
        }),
      );
    }
    if (separateRuntime) {
      // The run's share of the views and rootfs is given back only once its
      // container is certainly gone: a still-live container (a killed client
      // whose removal failed) keeps it, until the daemon's next start removes
      // leftover sandbox containers. A kept share is safer than a rootfs
      // detached under a live container.
      if (await separateRunGone(containerName)) {
        await releaseSeparateSandbox(project_id);
      } else {
        logger.error(
          "sandbox: the run's container may still be alive; keeping its views and rootfs",
          { project_id, containerName },
        );
      }
    }
    if (rootfs) {
      // Decrement overlay mount refcount; actual unmount happens only when
      // no other users (e.g., the main project container) are using it.
      await unmount(project_id);
    }
  }
}

/** Whether podman certainly lists no container named name (any failure is
 * no proof). */
async function containerGone(name: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) =>
    execFilePodman(
      ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"],
      { cwd: "/", timeout: 30_000 },
      (error, stdout) => resolve(!error && `${stdout ?? ""}`.trim() === ""),
    ),
  );
}

/** A separate run's container is gone (removed once more if it isn't); no
 * name: it was never started. Also used by the Codex device login on a
 * separate host (project-host codex-device-login-separate.ts). */
export async function separateRunGone(
  name: string | undefined,
): Promise<boolean> {
  if (!name) return true;
  if (await containerGone(name)) return true;
  await removeContainer(name);
  return await containerGone(name);
}

/** Best effort: a killed run's container is removed, never left behind. */
export async function removeContainer(name: string): Promise<void> {
  await new Promise<void>((resolve) =>
    execFilePodman(
      ["rm", "--force", "--time", "0", name],
      { cwd: "/", timeout: 30_000 },
      (error) => {
        if (error)
          logger.warn("could not remove a killed sandbox container", {
            name,
            err: `${error}`,
          });
        resolve();
      },
    ),
  );
}
