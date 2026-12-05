/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Keeps the host's runtime uid state current without waiting for a project
start: at daemon startup, every minute, and after each project start or
stop, it evaluates the configured mode (the decision a start would make) and
runs the self-check over the host's processes (runtime-uid-check.ts). The
heartbeat reports both. It also checks the pinned OCI runtime then
(oci-runtime.ts), so a separate host reports a wrong runtime before any
project starts.

At daemon startup on a host configured for separate (or misconfigured), side
containers left from an earlier mode are stopped: they would run project
code as the host-services uid. On a separate host every running project
container is then judged like a start (oci-runtime.ts scanRunningContainers):
at startup the ones not shown to run the pinned runtime are stopped (without
running any runtime); at each evaluation a definite mismatch is held and
stopped as after a start, and an unknown one keeps the host from starting
projects until it resolves. The operator still drains before a mode switch
(see the transition label in runtime-host.ts); this is the backstop.
*/

import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import { configuredContainerRuntimeCurrent } from "@cocalc/backend/podman/env";
import { executePodman, podman } from "@cocalc/backend/podman";
import { SHARED_BROWSER_APP_ID } from "@cocalc/util/shared-browser";
import {
  evaluateOciRuntime,
  markOciRuntimeScanUnknown,
  REAL_POST_START_DEPS,
  scanRunningContainers,
  type PostStartDeps,
  type RunningContainer,
} from "./oci-runtime";
import { hostRuntimeUidMode } from "./podman-launch";
import {
  noteRuntimeUidCheck,
  podmanUserNamespace,
  RUNTIME_UID_CHECK_INTERVAL_MS,
  runtimeIdentityForStart,
} from "./runtime-host";
import {
  judgeProcesses,
  readProcessTable,
  runtimeUidCheckContext,
  type RuntimeUidCheck,
} from "./runtime-uid-check";

const logger = getLogger("project-runner:runtime-uid-monitor");

// Containers that run project code beside the project's own (side
// containers), by name prefix. Selecting by name only chooses what to stop;
// the self-check measures the result by kernel facts. On a separate host a
// sandbox run (sandbox-*) runs under the project's own ids; one left from
// before a daemon restart is still removed at startup, since the daemon's
// count of the views it shares (podman.ts sandboxHolderCount) starts empty.
// The OCI runtime scan below judges project-* containers only: a sandbox run
// gets the pinned runtime from its launch policy, and is not checked again
// after it starts.
export const SIDE_CONTAINER_PREFIXES = [
  "acp-",
  "codex-",
  "sandbox-",
  "cocalc-rootfs-scan-",
  `${SHARED_BROWSER_APP_ID}-`,
];

export function isSideContainerName(name: string): boolean {
  return SIDE_CONTAINER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

// pasta's binaries in the container-runtime bundle (pasta may be its own
// file or a link to passt; the CPU-specific builds are what runs)
const PASTA_NAMES = ["passt", "pasta"].flatMap((name) => [
  name,
  `${name}.avx2`,
  `${name}.avx512`,
]);

export function pastaBinaries(
  runtime = configuredContainerRuntimeCurrent(),
): string[] {
  return runtime ? PASTA_NAMES.map((x) => join(runtime, "bin", x)) : [];
}

let lastViolations = 0;

/**
 * A scan in which every process could be judged, if one comes within a few
 * tries. The daemon starts short-lived processes all the time (its own podman
 * and helper calls); one that exits between the listing and its first read
 * can't be judged and is unknown. Each try is a complete, independent scan:
 * the first with violations is reported at once, else the first with nothing
 * unknown, else the last.
 */
export async function completeScan(
  scan: () => Promise<RuntimeUidCheck>,
  { tries = 3, pauseMs = 1000 }: { tries?: number; pauseMs?: number } = {},
): Promise<RuntimeUidCheck> {
  const before: number[] = [];
  let check = await scan();
  for (let i = 1; i < tries; i++) {
    if ((check.violations ?? 0) > 0 || check.unknown === 0) break;
    before.push(check.unknown);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    check = await scan();
  }
  // a host that keeps needing rescans shows it
  return {
    ...check,
    scans: before.length + 1,
    ...(before.length > 0 ? { unknown_before: before } : {}),
  };
}

/** Read the host's processes and judge them; never throws. */
export async function runRuntimeUidCheck(): Promise<
  RuntimeUidCheck | undefined
> {
  try {
    const { state } = hostRuntimeUidMode();
    const ctx = await runtimeUidCheckContext({
      configured: state,
      pastaBinaries: pastaBinaries(),
      podmanUserNs: await podmanUserNamespace(),
    });
    const check = await completeScan(async () =>
      judgeProcesses(
        await readProcessTable({ wantNs: (ruid) => ruid === ctx.runtimeUid }),
        ctx,
      ),
    );
    noteRuntimeUidCheck(check);
    const violations = check.violations ?? 0;
    if (violations > 0 && violations !== lastViolations) {
      // content-free: counts and namespace shapes, no names or arguments
      logger.error("runtime uid self-check found violations", {
        violations,
        unknown: check.unknown,
        old_mode_containers: check.old_mode_containers,
        detail: check.detail,
      });
    }
    lastViolations = violations;
    return check;
  } catch (err) {
    logger.warn("runtime uid self-check failed", { err: `${err}` });
    return undefined;
  }
}

/** The decision a start would make now (reported while idle); never throws. */
export async function evaluateRuntimeUidMode(): Promise<void> {
  try {
    await runtimeIdentityForStart();
  } catch (err) {
    logger.warn("evaluating the runtime uid mode failed", { err: `${err}` });
  }
}

/** Check the OCI runtime (preflight, or the keep-id report); never throws. */
export async function evaluateOciRuntimeNow(): Promise<void> {
  try {
    const { state } = hostRuntimeUidMode();
    await evaluateOciRuntime({
      mode: state,
      // what a keep-id start would pass (podman.ts imports this module)
      keepIdArgs: async () =>
        await (await import("./podman")).podmanRuntimeArgs(),
    });
  } catch (err) {
    logger.warn("evaluating the OCI runtime failed", { err: `${err}` });
  }
}

/** The host's running project containers with their init and conmon pids
 * (ps and inspect only: both run even while a container is quarantined). */
export async function listRunningProjectContainers({
  run = podman,
  exists = containerExists,
}: {
  run?: (
    args: string[],
    opts: { timeout: number },
  ) => Promise<{ stdout?: string }>;
  exists?: (name: string) => Promise<boolean | undefined>;
} = {}): Promise<RunningContainer[]> {
  const { stdout } = await run(
    ["ps", "--filter", "name=^project-", "--format", "{{.Names}}"],
    { timeout: 30 },
  );
  const names = `${stdout ?? ""}`
    .split("\n")
    .map((x) => x.trim())
    .filter((x) => x.startsWith("project-"));
  const out: RunningContainer[] = [];
  for (const name of names) {
    let pids = "";
    try {
      pids = `${
        (
          await run(
            [
              "inspect",
              "--format",
              "{{.State.Running}}|{{.State.Pid}}|{{.State.ConmonPid}}",
              name,
            ],
            { timeout: 30 },
          )
        ).stdout ?? ""
      }`.trim();
    } catch {
      // Gone meanwhile only if podman says so (exists: 1). Any other answer
      // is no evidence: the container is listed with unknown pids (0), and
      // the judge reports it unknown.
      if ((await exists(name)) === false) continue;
      out.push({ name, init_pid: 0, conmon_pid: 0 });
      continue;
    }
    const [running, init, conmon] = pids.split("|");
    // podman's own answer that it no longer runs
    if (running === "false") continue;
    // anything else unreadable is kept with pid 0: the judge reports it unknown
    const pid = (x: string | undefined) =>
      running === "true" && x != null && /^\d+$/.test(x) ? Number(x) : 0;
    out.push({ name, init_pid: pid(init), conmon_pid: pid(conmon) });
  }
  return out;
}

/** `podman container exists`: true (0), false (1), or undefined for any
 * other result (an error is not evidence either way). */
export async function containerExists(
  name: string,
  run: (args: string[]) => Promise<{ exit_code?: number }> = async (args) =>
    await executePodman(args, { timeout: 30, err_on_exit: false }),
): Promise<boolean | undefined> {
  try {
    const { exit_code } = await run(["container", "exists", name]);
    return exit_code === 0 ? true : exit_code === 1 ? false : undefined;
  } catch {
    return undefined;
  }
}

/** Judge the running project containers of a separate host; never throws.
 * A failed listing or judge makes the inventory unknown (the host refuses
 * starts) and returns false, so the startup phase is not used up by it. */
export async function scanRunningContainersNow(
  phase: "startup" | "periodic",
  {
    list = listRunningProjectContainers,
    deps = REAL_POST_START_DEPS,
  }: {
    list?: () => Promise<RunningContainer[]>;
    deps?: () => PostStartDeps;
  } = {},
): Promise<boolean> {
  if (hostRuntimeUidMode().state !== "separate") return true;
  try {
    await scanRunningContainers({ phase, list, deps: deps() });
    return true;
  } catch (err) {
    markOciRuntimeScanUnknown();
    logger.warn("judging the running project containers failed", {
      err: `${err}`,
    });
    return false;
  }
}

/** What the startup cleanup of side containers left from an earlier mode
 * found: ok only if the listing worked, every removal succeeded and a second
 * listing shows none left. */
export type SideCleanupResult =
  | { ok: true; stopped: string[] }
  | { ok: false; stopped: string[]; reason: string };

/** Remove side containers left from an earlier mode (daemon startup only),
 * then list again: any failure, or any left, is not ok. */
export async function cleanupLeftoverSideContainers({
  list = async () =>
    `${(await podman(["ps", "-a", "--format", "{{.Names}}"], { timeout: 30 })).stdout ?? ""}`,
  remove = async (name: string) => {
    await podman(["rm", "-f", "-t", "5", name], { timeout: 60 });
  },
}: {
  list?: () => Promise<string>;
  remove?: (name: string) => Promise<void>;
} = {}): Promise<SideCleanupResult> {
  const sideNames = (text: string) =>
    text
      .split("\n")
      .map((x) => x.trim())
      .filter((x) => x && isSideContainerName(x));
  let names: string[];
  try {
    names = sideNames(await list());
  } catch (err) {
    logger.error("listing side containers failed", { err: `${err}` });
    return { ok: false, stopped: [], reason: "list-failed" };
  }
  const stopped: string[] = [];
  const failed: string[] = [];
  for (const name of names) {
    try {
      await remove(name);
      stopped.push(name);
    } catch (err) {
      failed.push(name);
      logger.error("could not stop a leftover side container", {
        name,
        err: `${err}`,
      });
    }
  }
  if (stopped.length > 0) {
    logger.warn("stopped side containers left from an earlier mode", {
      count: stopped.length,
    });
  }
  if (failed.length > 0)
    return { ok: false, stopped, reason: `remove-failed:${failed.length}` };
  let left: string[];
  try {
    left = sideNames(await list());
  } catch (err) {
    logger.error("listing side containers again failed", { err: `${err}` });
    return { ok: false, stopped, reason: "relist-failed" };
  }
  if (left.length > 0) {
    logger.error("side containers left from an earlier mode are still listed", {
      count: left.length,
    });
    return { ok: false, stopped, reason: `still-listed:${left.length}` };
  }
  return { ok: true, stopped };
}

// The daemon's startup cleanup (once): browser starts on a separate host wait
// for it, and are refused unless it was ok (requireSideCleanupForBrowserStart).
let sideCleanup: Promise<SideCleanupResult> | undefined;

/**
 * Daemon startup, before browser starts are served (project-host main.ts):
 * on a host not on keep-id, remove the side containers left from an earlier
 * mode (a keep-id browser among them would run project code as the runtime
 * user). Runs once; later calls get the same result. Never throws.
 */
export function startupSideContainerCleanup(
  opts: Parameters<typeof cleanupLeftoverSideContainers>[0] = {},
): Promise<SideCleanupResult> {
  sideCleanup ??= (async (): Promise<SideCleanupResult> => {
    try {
      const { state } = hostRuntimeUidMode();
      if (state === "keep-id") return { ok: true, stopped: [] };
      return await cleanupLeftoverSideContainers(opts);
    } catch (err) {
      logger.error("the startup side container cleanup failed", {
        err: `${err}`,
      });
      return { ok: false, stopped: [], reason: "cleanup-failed" };
    }
  })();
  return sideCleanup;
}

/**
 * A browser start on a separate host: refused until the startup cleanup has
 * run and was ok (a start that arrives while it runs waits for it). A failed
 * cleanup is not retried: browsers started since would be removed with the
 * leftovers; the operator removes them and restarts the daemon.
 */
export async function requireSideCleanupForBrowserStart(): Promise<void> {
  if (sideCleanup == null)
    throw Error(
      "this host is still starting: start the browser again in a moment",
    );
  const result = await sideCleanup;
  if (!result.ok)
    throw Error(
      `containers left from this host's earlier runtime mode could not be removed (${result.reason}); browsers stay off until they are`,
    );
}

/** Tests only. */
export function resetSideCleanupForTests(): void {
  sideCleanup = undefined;
}

/** Stop side containers left from an earlier mode (daemon startup only). */
export async function stopLeftoverSideContainers({
  list = async () =>
    `${(await podman(["ps", "-a", "--format", "{{.Names}}"], { timeout: 30 })).stdout ?? ""}`,
  remove = async (name: string) => {
    await podman(["rm", "-f", "-t", "5", name], { timeout: 60 });
  },
}: {
  list?: () => Promise<string>;
  remove?: (name: string) => Promise<void>;
} = {}): Promise<string[]> {
  const names = (await list())
    .split("\n")
    .map((x) => x.trim())
    .filter((x) => x && isSideContainerName(x));
  const stopped: string[] = [];
  for (const name of names) {
    try {
      await remove(name);
      stopped.push(name);
    } catch (err) {
      logger.warn("could not stop a leftover side container", {
        name,
        err: `${err}`,
      });
    }
  }
  if (stopped.length > 0) {
    logger.warn("stopped side containers left from an earlier mode", {
      count: stopped.length,
    });
  }
  return stopped;
}

/**
 * One run at a time: a request while a run is going asks for exactly one
 * more run after it (the processes may have changed meanwhile), so an older
 * scan can never finish after, and overwrite, a newer one.
 */
export function serialRunner(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  let next: Promise<void> | undefined;
  const start = (): Promise<void> => {
    running = run()
      .catch(() => {})
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  return () => {
    if (running == null) return start();
    next ??= running.then(() => {
      next = undefined;
      return start();
    });
    return next;
  };
}

let timer: ReturnType<typeof setInterval> | undefined;

/** The startup scan until one completes, then the periodic one. */
export function containerScanner(
  scan: (
    phase: "startup" | "periodic",
  ) => Promise<boolean> = scanRunningContainersNow,
): () => Promise<void> {
  let startupScanned = false;
  return async () => {
    if (await scan(startupScanned ? "periodic" : "startup"))
      startupScanned = true;
  };
}

const scanContainers = containerScanner();
const tick = serialRunner(async () => {
  await evaluateRuntimeUidMode();
  // before the evaluation, so the report and the start gate see its result
  await scanContainers();
  await evaluateOciRuntimeNow();
  await runRuntimeUidCheck();
});

/** Run a check soon (after a project start or stop); serialized with the
 * minute timer's. */
export function scheduleRuntimeUidCheck(): void {
  void tick();
}

/** At daemon startup: evaluate, clean up side containers, then every minute. */
export async function startRuntimeUidMonitor(): Promise<void> {
  if (timer != null) return;
  // the startup cleanup (normally already awaited by project-host main.ts
  // before browser starts are served; once only)
  await startupSideContainerCleanup();
  await tick();
  timer = setInterval(() => void tick(), RUNTIME_UID_CHECK_INTERVAL_MS);
  timer.unref?.();
}

export function stopRuntimeUidMonitor(): void {
  if (timer != null) clearInterval(timer);
  timer = undefined;
}
