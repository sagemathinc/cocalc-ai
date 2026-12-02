/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Codex device login ("Sign in with ChatGPT") on a host in separate runtime-uid
mode.

On a keep-id host the login runs in the long-lived Codex side container
(codex-project.ts ensureContainer), which a separate host refuses. Here it
is a one-off sandbox run instead, like the ephemeral sandbox run of
project-runner's sandbox-exec.ts:

- the identity the project's start computes (separateIdentityForStart), the
  pinned OCI runtime checked first (requireOciRuntimeForStart), and its
  launch policy (sandboxLaunchPolicy: the project's map, --user 2001:2001,
  --runtime P);
- the project's idmapped rootfs, shared through acquireSeparateSandbox (which
  also holds the home view; it is never mounted into this container), made
  read-only for this run; HOME is an empty tmpfs;
- mounts: the Codex binary and the host's CA certificates (read-only), and
  the staging CODEX_HOME (read-write), handed to the run's ids
  (handOffWritableRunDir). No project home or scratch, no CoCalc bearer or
  agent token, no site key: the environment is CODEX_HOME, HOME, PATH and
  the certificate paths;
- the container is named sandbox-<project>-codex-login-..., so a project stop
  keeps the views while it lives and the daemon's start removes it if left
  over.

After the run (exit, cancel, or the deadline) the container must be proven
gone (separateRunGone: Podman lists no such container, removed once more if
it does). Only then is the staging home given back to the daemon and checked
(takeBackRunDir), and the run's share of the views and rootfs released.
Without that proof the share is kept, the staging home removed, and the
sign-in fails.
*/

import { randomBytes } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import getLogger from "@cocalc/backend/logger";
import { mountArg, spawnPodmanPiped } from "@cocalc/backend/podman";
import { localPath } from "@cocalc/project-runner/run/filesystem";
import { getImageNamePath } from "@cocalc/project-runner/run/rootfs";
import {
  acquireSeparateSandbox,
  networkArgument,
  projectPoolPodmanLauncher,
  releaseSeparateSandbox,
  resolveSharedScratchMount,
  separateIdentityForStart,
} from "@cocalc/project-runner/run/podman";
import {
  hostRuntimeUidMode,
  policyRuntimeArgs,
  sandboxLaunchPolicy,
} from "@cocalc/project-runner/run/podman-launch";
import { requireOciRuntimeForStart } from "@cocalc/project-runner/run/oci-runtime";
import {
  checkRunDir,
  handOffWritableRunDir,
  removeHandedOffRunDir,
  takeBackRunDir,
} from "@cocalc/project-runner/run/sandbox-handoff";
import {
  removeContainer,
  separateRunGone,
} from "@cocalc/project-runner/run/sandbox-exec";
import { checkDaemonStateAfterSeparateStart } from "@cocalc/project-runner/run/runtime-hardening";
import { DEFAULT_PROJECT_RUNTIME_HOME } from "@cocalc/util/project-runtime";
import { getOptionalCertMounts, resolveCodexBinary } from "./codex-project";
import { PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME } from "./codex-runtime-paths";
import { SHELL_ENVIRONMENT_EXCLUDE_CONFIG } from "./shell-snapshots";

const logger = getLogger("project-host:codex-device-login-separate");

// OpenAI's device codes expire long before this; a login still running then
// is stopped, so it can't hold the project's views and rootfs forever.
const LOGIN_DEADLINE_MS = 30 * 60_000;

const LOGIN_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface SeparateCodexDeviceLogin {
  // the podman client: the login's stdout and stderr, live
  proc: ChildProcessWithoutNullStreams;
  containerName: string;
  /**
   * Resolves with the client's exit once the container is proven gone, the
   * staging home is the daemon's again and checked, and the run's share is
   * released. Rejects when any of that fails: the sign-in must fail.
   */
  settled: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Stop the login: kill the client and remove the container. */
  cancel: () => void;
}

/**
 * Run `codex login --device-auth` for projectId on a separate host, writing
 * to codexHome (a private staging directory of the daemon, see above).
 */
export async function spawnCodexDeviceLoginSeparate({
  projectId,
  codexHome,
}: {
  projectId: string;
  codexHome: string;
}): Promise<SeparateCodexDeviceLogin> {
  if (hostRuntimeUidMode().state !== "separate") {
    throw Error("this device login runs only on a separate host");
  }
  const { home, scratch } = await localPath({ project_id: projectId });
  const image = (await readFile(getImageNamePath(home), "utf8")).trim();
  // The identity the project's start computes, and its checks.
  const identity = await separateIdentityForStart({
    project_id: projectId,
    home,
    scratch,
    sharedScratch: (await resolveSharedScratchMount())?.source,
  });
  // the pinned OCI runtime, checked as before a project start
  await requireOciRuntimeForStart(projectId, { mode: "separate" });
  const policy = sandboxLaunchPolicy(identity);
  if (identity.mode !== "separate") throw Error("unreachable");
  const codex = await resolveCodexBinary();
  const certs = await getOptionalCertMounts();
  // only a private staging directory of the daemon is handed over (and
  // removed when that fails)
  await checkRunDir(codexHome);

  const runtime = await acquireSeparateSandbox({
    project_id: projectId,
    home,
    scratch: false,
    image,
    uid: identity.uid,
  });
  const containerName = `sandbox-${projectId}-codex-login-${Date.now()}-${randomBytes(4).toString("hex")}`;
  let proc: ChildProcessWithoutNullStreams;
  let handedOff = false;
  try {
    handedOff = true;
    await handOffWritableRunDir(codexHome, {
      uid: identity.uid,
      gid: identity.gid,
      innerUid: identity.innerUid!,
      innerGid: identity.innerGid!,
    });
    const env: Record<string, string> = {
      CODEX_HOME: PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME,
      HOME: DEFAULT_PROJECT_RUNTIME_HOME,
      PATH: LOGIN_PATH,
      ...certs.env,
    };
    const args: string[] = [
      "run",
      ...policyRuntimeArgs(policy)!,
      "--cgroups=disabled",
      "--rm",
      "-i",
      ...policy.usernsArgs,
      // the project's rootfs is shared with its container: never written here
      "--read-only",
      "--security-opt=no-new-privileges",
      networkArgument(),
      "--name",
      containerName,
      "--workdir",
      DEFAULT_PROJECT_RUNTIME_HOME,
    ];
    for (const [key, value] of Object.entries(env)) {
      args.push("-e", `${key}=${value}`);
    }
    args.push("--tmpfs", DEFAULT_PROJECT_RUNTIME_HOME);
    args.push(
      mountArg({
        source: codex.mount,
        target: "/opt/codex/bin",
        readOnly: true,
      }),
    );
    for (const mount of certs.mounts) {
      args.push(
        mountArg({
          source: mount.source,
          target: mount.target,
          readOnly: true,
        }),
      );
    }
    args.push(
      mountArg({
        source: codexHome,
        target: PROJECT_RUNTIME_SUBSCRIPTION_CODEX_HOME,
      }),
    );
    args.push("--rootfs", runtime.rootfs);
    args.push(
      codex.containerPath,
      "--config",
      SHELL_ENVIRONMENT_EXCLUDE_CONFIG,
      "login",
      "--device-auth",
    );
    logger.debug("codex device login (separate): podman", {
      projectId,
      containerName,
    });
    proc = spawnPodmanPiped(args, {
      launcher: projectPoolPodmanLauncher(projectId),
      policy,
      // see sandbox-exec.ts: never a cwd that may vanish under the runtime
      cwd: "/",
    });
  } catch (err) {
    // nothing runs: the staging home goes (the sign-in fails), the share is
    // given back
    if (handedOff) {
      await removeHandedOffRunDir(codexHome).catch((err) =>
        logger.warn("codex device login: could not remove the staging home", {
          projectId,
          err: `${err}`,
        }),
      );
    }
    await releaseSeparateSandbox(projectId);
    throw err;
  }

  const cancel = () => {
    try {
      proc.kill("SIGTERM");
    } catch (err) {
      logger.debug("codex device login: kill failed", { err: `${err}` });
    }
    void removeContainer(containerName);
  };
  const deadline = setTimeout(() => {
    logger.warn("codex device login: deadline reached; stopping it", {
      projectId,
      containerName,
    });
    cancel();
  }, LOGIN_DEADLINE_MS);
  deadline.unref?.();

  const finish = async (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    clearTimeout(deadline);
    if (!(await separateRunGone(containerName).catch(() => false))) {
      // A kept share is safer than a rootfs detached under a live container;
      // the daemon's next start removes the leftover container.
      logger.error(
        "codex device login: the container may still be alive; keeping its views and rootfs",
        { projectId, containerName },
      );
      await removeHandedOffRunDir(codexHome).catch((err) =>
        logger.warn("codex device login: could not remove the staging home", {
          projectId,
          err: `${err}`,
        }),
      );
      throw Error("the sign-in's container could not be stopped");
    }
    // Podman relaxes the parents of the paths it's given; the daemon's state
    // must stay private (reported, restored), as after a start.
    await checkDaemonStateAfterSeparateStart().catch((err) =>
      logger.warn("codex device login: daemon state check failed", {
        err: `${err}`,
      }),
    );
    try {
      await takeBackRunDir(codexHome);
    } finally {
      await releaseSeparateSandbox(projectId);
    }
    return { code, signal };
  };

  const settled = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    let done = false;
    const end = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      finish(code, signal).then(resolve, reject);
    };
    proc.once("close", (code, signal) => end(code, signal));
    proc.on("error", (err) => {
      logger.warn("codex device login: podman client error", {
        projectId,
        err: `${err}`,
      });
      // never started (no pid): no close follows; otherwise wait for it
      if (proc.pid == null) end(null, null);
    });
  });
  // the caller handles the outcome; never an unhandled rejection
  settled.catch(() => {});

  return { proc, containerName, settled, cancel };
}
