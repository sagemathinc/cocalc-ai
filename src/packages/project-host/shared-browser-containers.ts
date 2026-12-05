/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A project's shared browsers each run in a container of their own, next to
the project's, so a site that breaks into Chromium gets neither the
project's files nor its network (unless the project asks for that) nor the
host.  The project's `cocalc project browser serve` asks for its container
here, as the project; everything about the container is decided here, from
host-managed paths only (never a path inside the project, which the project
could swap for a symlink just before it is mounted).

The container:
- the project's own root filesystem, read-only, and CoCalc's tools
  read-only (Chromium, node, the CLI, whose `container-entry` it runs);
- SHARED_BROWSER_RUN_DIR: the directory it shares with the project (the
  DevTools socket it serves, the keyring socket the project serves);
- /profiles: the project's browser profiles, on the host, never in the
  project (so not in its snapshots or backups);
- Chromium's own sandbox: all capabilities dropped except SYS_CHROOT
  (inside the rootless user namespace), no new privileges;
- its own network namespace, in the project's cgroup pool, so the project's
  network policy applies to it, with no way to the host (see
  ownNetworkArgument); or, when asked (and always for a project without
  internet), the project's network.

On a host in separate runtime-uid mode the browser runs like the project's
container, under the project's own ids (sharedBrowserLaunchPolicy: the
identity's map, --user 2001:2001, the pinned OCI runtime):
- the project's idmapped rootfs and its browser-run VIEW (never the raw dir),
  taken under the project's lifecycle lock (project-runner's
  runSeparateBrowser), and only while the project runs with that view
  mounted and current;
- the profiles dir becomes the separate uid's (handOffPersistentDir), and
  back on a keep-id host (takeBackPersistentDir), never walked: Chromium
  leaves symlinks there;
- its rootfs lease goes back only once Podman lists no container of its name
  (releaseSeparateBrowser); a project's stop keeps the views and rootfs while
  it lists one of its browsers.
*/

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { extractProjectSubject } from "@cocalc/conat/auth/subject-policy";
import type { Client } from "@cocalc/conat/core/client";
import getLogger from "@cocalc/backend/logger";
import { isValidUUID } from "@cocalc/util/misc";
import { data } from "@cocalc/backend/data";
import { mountArg, podman } from "@cocalc/backend/podman";
import type { PodmanLaunchPolicy } from "@cocalc/backend/podman/launch-policy";
import {
  hostRuntimeUidMode,
  policyRuntimeArgs,
  sharedBrowserLaunchPolicy,
  sideLaunchPolicy,
} from "@cocalc/project-runner/run/podman-launch";
import { localPath } from "@cocalc/project-runner/run/filesystem";
import { getCoCalcMounts } from "@cocalc/project-runner/run/mounts";
import {
  networkArgument,
  podmanRuntimeArgs,
  projectBrowserRunHostPath,
  projectPoolPodmanLauncher,
  projectPoolPodmanLauncherUnderAppArmor,
  releaseSeparateBrowser,
  resolveSharedScratchMount,
  adoptSeparateBrowser,
  runSeparateBrowser,
  separateBrowserHolds,
  separateBrowserProven,
  separateIdentityForStart,
  verifyProjectContainerInPool,
} from "@cocalc/project-runner/run/podman";
import { requireOciRuntimeForStart } from "@cocalc/project-runner/run/oci-runtime";
import { requireSideCleanupForBrowserStart } from "@cocalc/project-runner/run/runtime-uid-monitor";
import { checkDaemonStateAfterSeparateStart } from "@cocalc/project-runner/run/runtime-hardening";
import {
  handOffPersistentDir,
  REAL_HANDOFF_DEPS,
  removeHandedOffRunDir,
  takeBackPersistentDir,
  type HandoffDeps,
  type HandoffIds,
} from "@cocalc/project-runner/run/sandbox-handoff";
import {
  getImageNamePath,
  mount as mountRootFs,
  unmount as unmountRootFs,
} from "@cocalc/project-runner/run/rootfs";
import {
  isSharedBrowserAppId,
  SHARED_BROWSER_APP_ID,
  SHARED_BROWSER_RUN_DIR,
  sharedBrowserContainerName,
} from "@cocalc/util/shared-browser";
import { readFile } from "node:fs/promises";

import { projectNetworkPolicyFromRunQuota } from "./network-policy";
import { getProject } from "./sqlite/projects";

const logger = getLogger("project-host:shared-browser-containers");

export const SHARED_BROWSER_SUBJECT = "project.*.shared-browser.-";

const MAX_BROWSERS_PER_PROJECT = 4;
const PROFILES_TARGET = "/profiles";
const NODE = "/opt/cocalc/bin/node";
const CLI = "/opt/cocalc/bin2/cocalc-cli.js";

export type SharedBrowserNetwork = "own" | "project";

export interface SharedBrowserStartRequest {
  appId: string;
  // "project": the project's network (its localhost servers); always so for
  // a project without internet access.
  network?: SharedBrowserNetwork;
  // The project's browser key fingerprint: sign-ins are kept only with it.
  keyFingerprint?: string | null;
  // Pages to reopen.
  urls?: string[];
}

export interface SharedBrowserContainerInfo {
  name: string;
  network: SharedBrowserNetwork;
  // The DevTools socket, as the project sees it.
  socket: string;
}

function sharedBrowserProfilesRoot(): string {
  return join(data, "shared-browser-profiles");
}

export function sharedBrowserProfilesHostPath(project_id: string): string {
  return join(sharedBrowserProfilesRoot(), project_id);
}

// data/shared-browser-profiles: the daemon's, private (0700).
async function ensurePrivateProfilesRoot({
  daemonUid,
  lstat,
}: HandoffDeps): Promise<void> {
  const root = sharedBrowserProfilesRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== daemonUid)
    throw Error("the browser profiles directory is not the host's");
  if ((info.mode & 0o077) !== 0) await chmod(root, 0o700);
}

/**
 * The project's browser profiles dir, made usable by the browser's ids, as
 * a host path: on a separate host (ids given) the separate uid's
 * (handOffPersistentDir: handed over if it is the daemon's, new or from
 * keep-id times; used as is if it is the run's already); on a keep-id host
 * the daemon's (taken back if a separate host's run left it, and only while
 * no browser of the project is listed).
 */
export async function prepareSharedBrowserProfiles(
  project_id: string,
  ids: HandoffIds | undefined,
  {
    deps = REAL_HANDOFF_DEPS(),
    browsersListed = async () =>
      (await runningBrowserContainers(project_id)).length > 0,
  }: {
    deps?: HandoffDeps;
    browsersListed?: () => Promise<boolean>;
  } = {},
): Promise<string> {
  const profiles = sharedBrowserProfilesHostPath(project_id);
  if (ids == null) {
    await mkdir(profiles, { recursive: true, mode: 0o700 });
    const info = await deps.lstat(profiles);
    if (info.uid !== deps.daemonUid) {
      // left from separate times: back to the daemon's (the project user of
      // a keep-id browser), never under a browser that may still use it
      if (await browsersListed())
        throw Error(
          "a browser of this project from before this host's runtime mode changed is still running: restart the project",
        );
      await ensurePrivateProfilesRoot(deps);
      await takeBackPersistentDir(profiles, deps);
    }
    return profiles;
  }
  await ensurePrivateProfilesRoot(deps);
  await mkdir(profiles, { mode: 0o700 }).catch((err) => {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  });
  await handOffPersistentDir(profiles, ids, deps);
  return profiles;
}

// One lease on the project's rootfs per running browser container.
const rootfsLeases = new Set<string>();

// A project's browser containers start and stop one at a time: a start that
// arrives while a stop removes the container must not reuse it, and two
// starts must not both pass the limit.
const projectQueues = new Map<string, Promise<unknown>>();
export function oneAtATime<T>(
  project_id: string,
  fn: () => Promise<T>,
): Promise<T> {
  const next = (projectQueues.get(project_id) ?? Promise.resolve())
    .catch(() => {})
    .then(fn);
  projectQueues.set(project_id, next);
  const forget = () => {
    if (projectQueues.get(project_id) === next)
      projectQueues.delete(project_id);
  };
  next.then(forget, forget);
  return next;
}

function projectOf(context: { subject?: string } | undefined): string {
  const project_id = extractProjectSubject(`${context?.subject ?? ""}`);
  if (!project_id) throw Error("not a project subject");
  return project_id;
}

export function validateStartRequest(
  request: SharedBrowserStartRequest,
): Required<Omit<SharedBrowserStartRequest, "keyFingerprint">> & {
  keyFingerprint: string | null;
} {
  const appId = `${request?.appId ?? ""}`;
  if (!isSharedBrowserAppId(appId)) throw Error("invalid shared browser id");
  const network = request?.network === "project" ? "project" : "own";
  const keyFingerprint =
    request?.keyFingerprint == null ? null : `${request.keyFingerprint}`;
  if (keyFingerprint != null && !/^[0-9a-f]{8,128}$/.test(keyFingerprint))
    throw Error("invalid key fingerprint");
  const urls = (Array.isArray(request?.urls) ? request.urls : [])
    .map((url) => `${url}`)
    .filter((url) => /^https?:\/\/[^\s]{1,2000}$/.test(url))
    .slice(0, 20);
  return { appId, network, keyFingerprint, urls };
}

async function runningBrowserContainers(project_id: string): Promise<string[]> {
  const prefix = sharedBrowserContainerName(project_id, SHARED_BROWSER_APP_ID);
  const { stdout } = await podman(
    ["ps", "--format", "{{.Names}}", "--filter", `name=^${prefix}`],
    { timeout: 30 },
  );
  return `${stdout ?? ""}`
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name === prefix || name.startsWith(`${prefix}-`));
}

// Every container of the project's browsers Podman has, in any state (ps -a:
// paused or created ones too), for the checks before the profiles handoff:
// a paused pre-switch keep-id browser must not escape them. A failure throws.
async function listedBrowserContainers(project_id: string): Promise<string[]> {
  const prefix = sharedBrowserContainerName(project_id, SHARED_BROWSER_APP_ID);
  const { stdout } = await podman(
    ["ps", "-a", "--format", "{{.Names}}", "--filter", `name=^${prefix}`],
    { timeout: 30 },
  );
  return `${stdout ?? ""}`
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name === prefix || name.startsWith(`${prefix}-`));
}

async function containerLabel(
  name: string,
  label: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await podman(
      ["inspect", "--format", `{{index .Config.Labels "${label}"}}`, name],
      { timeout: 30 },
    );
    return `${stdout ?? ""}`.trim();
  } catch {
    return undefined;
  }
}

async function removeContainer(project_id: string, name: string) {
  await podman(["rm", "-f", "-t", "5", name], { timeout: 60 }).catch(() => {});
  if (separateBrowserHolds(project_id, name)) {
    // a separate host's: its lease goes back only once the container is
    // proven gone (kept, and logged, otherwise)
    await releaseSeparateBrowser(project_id, name);
    return;
  }
  if (rootfsLeases.delete(name))
    await unmountRootFs(project_id).catch((err) =>
      logger.warn("rootfs release failed", { project_id, err: `${err}` }),
    );
}

// Chromium's sandbox makes user namespaces.  Ubuntu lets only processes
// under an AppArmor profile that allows it (its "podman" profile does, as its
// "chrome" profile does for Chrome); CoCalc's own podman, under /opt, gets
// no profile by path.  So this container, and only it (not the project's),
// runs under that profile where the host has it.
let appArmorPrefix: Promise<string[]> | null = null;
function podmanAppArmorPrefix(): Promise<string[]> {
  appArmorPrefix ??= new Promise((resolve) =>
    execFile(
      "aa-exec",
      ["-p", "podman", "--", "true"],
      { timeout: 10_000 },
      (err) => resolve(err ? [] : ["aa-exec", "-p", "podman", "--"]),
    ),
  );
  return appArmorPrefix;
}

// A browser on a network of its own reaches the internet (as the project's
// network policy allows) and nothing on the host.  A project's network maps
// the host's loopback to its gateway (--map-gw: how it reaches the host's
// conat server), and podman maps host.containers.internal to the host's
// address (--map-guest-addr, in pasta since 2024-08).  A browser talks to its
// project only through the sockets in its run directory, so it gets neither.
export function ownNetworkArgument(
  projectNetwork: string,
  pastaMapsGuestAddr: boolean,
): string {
  if (projectNetwork === "--network=none") return projectNetwork;
  if (projectNetwork.startsWith("--network=slirp4netns"))
    return "--network=slirp4netns:allow_host_loopback=false";
  return pastaMapsGuestAddr
    ? "--network=pasta:--no-map-gw,--map-guest-addr,none"
    : "--network=pasta:--no-map-gw";
}

// Whether the pasta podman runs knows --map-guest-addr (Ubuntu 24.04's does
// not, and refuses the option).
let mapsGuestAddr: Promise<boolean> | null = null;
function pastaMapsGuestAddr(): Promise<boolean> {
  mapsGuestAddr ??= (async () => {
    try {
      const { stdout } = await podman(
        ["info", "--format", "{{.Host.Pasta.Executable}}"],
        { timeout: 30 },
      );
      const pasta = `${stdout ?? ""}`.trim();
      if (!pasta) return false;
      return await new Promise<boolean>((resolve) =>
        execFile(pasta, ["--help"], { timeout: 10_000 }, (_err, out) =>
          resolve(`${out ?? ""}`.includes("--map-guest-addr")),
        ),
      );
    } catch (err) {
      logger.warn("could not tell which pasta podman runs", { err: `${err}` });
      return false;
    }
  })();
  return mapsGuestAddr;
}

async function browserLauncher(project_id: string) {
  const launcher = projectPoolPodmanLauncher(project_id);
  const prefix = await podmanAppArmorPrefix();
  if (prefix.length === 0) return launcher;
  return projectPoolPodmanLauncherUnderAppArmor(project_id);
}

export async function startSharedBrowserContainer(
  project_id: string,
  request: SharedBrowserStartRequest,
): Promise<SharedBrowserContainerInfo> {
  const valid = validateStartRequest(request);
  return await oneAtATime(project_id, () => startContainer(project_id, valid));
}

type SeparateIdentity = Extract<
  Awaited<ReturnType<typeof separateIdentityForStart>>,
  { mode: "separate" }
>;

// A separate host's launch gate for the project's browser: the identity the
// project's start computes, the pinned OCI runtime checked first, and the
// policy minted from them (refused unless the identity is separate).
async function separateGate(project_id: string): Promise<{
  home: string;
  identity: SeparateIdentity;
  ids: HandoffIds;
  policy: PodmanLaunchPolicy;
}> {
  const { home, scratch } = await localPath({ project_id, ensure: false });
  const identity = await separateIdentityForStart({
    project_id,
    home,
    scratch,
    sharedScratch: (await resolveSharedScratchMount())?.source,
  });
  await requireOciRuntimeForStart(project_id, { mode: "separate" });
  const policy = sharedBrowserLaunchPolicy(identity);
  if (
    identity.mode !== "separate" ||
    identity.innerUid == null ||
    identity.innerGid == null
  )
    throw Error("this project's runtime ids are unknown");
  return {
    home,
    identity,
    ids: {
      uid: identity.uid,
      gid: identity.gid,
      innerUid: identity.innerUid,
      innerGid: identity.innerGid,
    },
    policy,
  };
}

// The browser's podman run argv: the same in both modes but for the runtime
// and user namespace arguments, the run dir's source (the raw dir, or its
// view on a separate host) and the rootfs.
async function browserRunArgs({
  project_id,
  appId,
  name,
  network,
  keyFingerprint,
  urls,
  runtimeArgs,
  usernsArgs,
  runDir,
  profiles,
  rootfs,
}: {
  project_id: string;
  appId: string;
  name: string;
  network: SharedBrowserNetwork;
  keyFingerprint: string | null;
  urls: string[];
  runtimeArgs: string[];
  usernsArgs: readonly string[];
  runDir: string;
  profiles: string;
  rootfs: string;
}): Promise<string[]> {
  const args: string[] = [
    "run",
    ...runtimeArgs,
    "--cgroups=disabled",
    "--detach",
    "--rm",
    ...usernsArgs,
    network === "project"
      ? `--network=container:project-${project_id}`
      : ownNetworkArgument(networkArgument(), await pastaMapsGuestAddr()),
    "--name",
    name,
    "--label",
    `cocalc.browser.network=${network}`,
    "--label",
    `cocalc.browser.key=${keyFingerprint ?? ""}`,
    // Chromium's own sandbox needs to chroot in its namespaces.  And CoCalc's
    // node may carry cap_net_bind_service (the host's, to serve port 443):
    // exec fails without it in the bounding set.  Both only within this
    // container's rootless user namespace and network.
    "--cap-drop=all",
    "--cap-add=SYS_CHROOT",
    "--cap-add=NET_BIND_SERVICE",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,size=1g,mode=1777",
    "--tmpfs",
    "/dev/shm:rw,size=512m",
    "--pids-limit",
    "2048",
    "-e",
    "HOME=/tmp",
    "-e",
    "PATH=/usr/local/bin:/usr/bin:/bin",
  ];
  if (network === "own") args.push("--hostname", "browser");
  const mounts = getCoCalcMounts();
  for (const source in mounts)
    if (existsSync(source))
      args.push(mountArg({ source, target: mounts[source], readOnly: true }));
  args.push(mountArg({ source: runDir, target: SHARED_BROWSER_RUN_DIR }));
  args.push(mountArg({ source: profiles, target: PROFILES_TARGET }));
  args.push("--rootfs", rootfs);
  args.push(
    NODE,
    CLI,
    "project",
    "browser",
    "container-entry",
    "--run-dir",
    `${SHARED_BROWSER_RUN_DIR}/${appId}`,
  );
  if (keyFingerprint)
    args.push(
      "--profile-dir",
      `${PROFILES_TARGET}/${appId}`,
      "--key-fingerprint",
      keyFingerprint,
    );
  if (urls.length > 0) args.push("--url", ...urls);
  return args;
}

async function startContainer(
  project_id: string,
  {
    appId,
    keyFingerprint,
    urls,
    ...rest
  }: ReturnType<typeof validateStartRequest>,
): Promise<SharedBrowserContainerInfo> {
  // The launch gate: a separate host runs the browser under the project's
  // ids (or refuses); keep-id gets the side policy it always had; an invalid
  // mode is refused. A refusal issues no podman call at all.
  // On a separate host, nothing is started or adopted before the daemon's
  // startup cleanup of containers left from an earlier mode has run and was
  // ok (a keep-id browser among them would run as the runtime user).
  if (hostRuntimeUidMode().state === "separate")
    await requireSideCleanupForBrowserStart();
  const separate =
    hostRuntimeUidMode().state === "separate"
      ? await separateGate(project_id)
      : undefined;
  const launchPolicy =
    separate?.policy ?? sideLaunchPolicy("shared-browser", "run");
  const runRoot = projectBrowserRunHostPath(project_id);
  if (!existsSync(runRoot))
    throw Error(
      "this project started before its host could give browsers their own containers: restart the project",
    );
  // A project without internet access: the browser reaches only what the
  // project does.
  const network: SharedBrowserNetwork =
    projectNetworkPolicyFromRunQuota(getProject(project_id)?.run_quota) ===
    "normal"
      ? rest.network
      : "project";
  const name = sharedBrowserContainerName(project_id, appId);
  const socket = `${SHARED_BROWSER_RUN_DIR}/${appId}/cdp.sock`;
  const running = await runningBrowserContainers(project_id);
  if (running.includes(name)) {
    const same =
      (await containerLabel(name, "cocalc.browser.network")) === network &&
      (await containerLabel(name, "cocalc.browser.key")) ===
        (keyFingerprint ?? "");
    if (same) {
      if (separate != null && !separateBrowserProven(project_id, name)) {
        // not known here to be separate (it outlived a daemon restart, or a
        // stop gave it a lease): proven to run as the project's separate user
        // with the pinned runtime, or removed and refused (adoptSeparateBrowser)
        const image = (
          await readFile(getImageNamePath(separate.home), "utf8")
        ).trim();
        const adopted = await adoptSeparateBrowser({
          project_id,
          name,
          home: separate.home,
          image,
          uid: separate.identity.uid,
          gid: separate.identity.gid,
        });
        if (!adopted)
          throw Error(
            "this project's browser stopped while it was being started; start it again",
          );
      }
      return { name, network, socket };
    }
    await removeContainer(project_id, name);
  } else if (running.length >= MAX_BROWSERS_PER_PROJECT) {
    throw Error(
      `a project runs at most ${MAX_BROWSERS_PER_PROJECT} browsers at once`,
    );
  } else {
    // A stopped one of the same name.
    await podman(["rm", "-f", name], { timeout: 30 }).catch(() => {});
  }

  const home =
    separate?.home ?? (await localPath({ project_id, ensure: false })).home;
  const image = (await readFile(getImageNamePath(home), "utf8")).trim();
  if (separate != null) {
    // The profiles go to the separate uid below; every other browser of the
    // project Podman has (any state: ps -a) must first be proven separate (or
    // removed): a pre-switch keep-id browser must never see them handed over.
    for (const other of await listedBrowserContainers(project_id)) {
      if (other === name || separateBrowserProven(project_id, other)) continue;
      const adopted = await adoptSeparateBrowser({
        project_id,
        name: other,
        home,
        image,
        uid: separate.identity.uid,
        gid: separate.identity.gid,
      });
      // false: gone meanwhile (fine) or not checkable (refused)
      if (!adopted && (await listedBrowserContainers(project_id)).includes(other))
        throw Error(
          "another browser of this project could not be checked; start it again",
        );
    }
  }
  const launch = async (args: string[]) => {
    logger.debug("starting browser container", {
      project_id,
      name,
      network,
      kept: !!keyFingerprint,
      separate: separate != null,
    });
    await podman(args, {
      launcher: await browserLauncher(project_id),
      policy: launchPolicy,
      timeout: 120,
    });
    await verifyProjectContainerInPool({ project_id, name });
  };
  const request = { project_id, appId, name, network, keyFingerprint, urls };

  if (separate != null) {
    const ids = separate.ids;
    await runSeparateBrowser(
      { project_id, name, home, image, uid: separate.identity.uid },
      async ({ rootfs, browserRun }) => {
        // Under the project's lifecycle lock: no profiles handoff while any
        // other browser of the project Podman lists is not proven separate.
        const unproven = (await listedBrowserContainers(project_id)).filter(
          (other) => other !== name && !separateBrowserProven(project_id, other),
        );
        if (unproven.length > 0)
          throw Error(
            "another browser of this project is not shown to run as the project's own user: its profiles are not handed over; start it again",
          );
        const profiles = await prepareSharedBrowserProfiles(project_id, ids);
        const args = await browserRunArgs({
          ...request,
          runtimeArgs: policyRuntimeArgs(launchPolicy)!,
          usernsArgs: launchPolicy.usernsArgs,
          // the project's view of its browser-run dir, never the dir itself
          runDir: browserRun,
          profiles,
          rootfs,
        });
        try {
          await launch(args);
        } catch (err) {
          // runSeparateBrowser gives the lease back once it is proven gone
          await podman(["rm", "-f", "-t", "5", name], { timeout: 60 }).catch(
            () => {},
          );
          throw err;
        } finally {
          // Podman relaxes the parents of the paths it's given; the daemon's
          // state must stay private (reported, restored), as after a start.
          await checkDaemonStateAfterSeparateStart().catch((err) =>
            logger.warn("browser: daemon state check failed", {
              err: `${err}`,
            }),
          );
        }
      },
    );
    return { name, network, socket };
  }

  const profiles = await prepareSharedBrowserProfiles(project_id, undefined);
  const rootfs = await mountRootFs({ project_id, home, config: { image } });
  rootfsLeases.add(name);
  const args = await browserRunArgs({
    ...request,
    runtimeArgs: await podmanRuntimeArgs(),
    usernsArgs: launchPolicy.usernsArgs,
    runDir: runRoot,
    profiles,
    rootfs,
  });
  try {
    await launch(args);
  } catch (err) {
    await removeContainer(project_id, name);
    throw err;
  }
  return { name, network, socket };
}

export async function stopSharedBrowserContainer(
  project_id: string,
  appId: string,
): Promise<void> {
  if (!isSharedBrowserAppId(appId)) throw Error("invalid shared browser id");
  await oneAtATime(project_id, () =>
    removeContainer(project_id, sharedBrowserContainerName(project_id, appId)),
  );
}

/**
 * Profiles of projects this host no longer has (moved or deleted).  Only
 * those: a stopped project keeps its browsers' sign-ins.  A dir a separate
 * host's browser made its own (or left entries in) can't be removed by the
 * daemon itself: `podman unshare rm -rf --one-file-system` removes exactly
 * it.
 */
export async function cleanupStaleSharedBrowserProfiles(
  known: (project_id: string) => boolean = (id) => getProject(id) != null,
  deps: HandoffDeps = REAL_HANDOFF_DEPS(),
): Promise<void> {
  const root = sharedBrowserProfilesRoot();
  let entries: string[] = [];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  for (const project_id of entries) {
    if (!isValidUUID(project_id) || known(project_id)) continue;
    logger.debug("removing browser profiles of a project not on this host", {
      project_id,
    });
    const dir = join(root, project_id);
    try {
      const info = await deps.lstat(dir);
      if (info.uid === deps.daemonUid || info.isSymbolicLink()) {
        try {
          await rm(dir, { recursive: true, force: true });
          continue;
        } catch (err) {
          if (info.isSymbolicLink()) throw err;
          // entries the daemon can't remove: below
        }
      }
      await removeHandedOffRunDir(dir, deps);
    } catch (err) {
      logger.warn("could not remove a project's browser profiles", {
        project_id,
        err: `${err}`,
      });
    }
  }
}

export async function initSharedBrowserService(client: Client) {
  logger.debug("starting shared browser service", {
    subject: SHARED_BROWSER_SUBJECT,
  });
  void cleanupStaleSharedBrowserProfiles().catch((err) =>
    logger.warn("browser profile cleanup failed", { err: `${err}` }),
  );
  return await client.service(SHARED_BROWSER_SUBJECT, {
    async start(
      this: { subject?: string },
      request: SharedBrowserStartRequest,
    ): Promise<SharedBrowserContainerInfo> {
      return await startSharedBrowserContainer(projectOf(this), request);
    },
    async stop(this: { subject?: string }, appId: string): Promise<null> {
      await stopSharedBrowserContainer(projectOf(this), `${appId ?? ""}`);
      return null;
    },
  });
}
