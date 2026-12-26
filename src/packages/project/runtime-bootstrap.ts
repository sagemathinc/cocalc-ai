/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chown,
  chmod,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_PROJECT_RUNTIME_GID,
  DEFAULT_PROJECT_RUNTIME_HOME,
  DEFAULT_PROJECT_RUNTIME_UID,
  DEFAULT_PROJECT_RUNTIME_USER,
} from "@cocalc/util/project-runtime";
import type { RuntimePackage } from "@cocalc/comm/project-status/types";
import { getLogger } from "./logger";

const logger = getLogger("runtime-bootstrap");

export type RuntimeIdentity = {
  user: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
};

const DISABLED_RUNTIME_PASSWORD_HASH =
  "$6$cocalcruntime$2xieJC95lcJzQ05t39hXoMmKKs4hYtiKuOTfoHqbIaFG2rb8JC7M0bPdSej2EFWrhnuKZbqijNAoOZKnqZepp1";
const GCE_UBUNTU_MIRROR_RE =
  /https?:\/\/[A-Za-z0-9.-]*gce(?:\.clouds)?\.archive\.ubuntu\.com\/ubuntu\//g;

function parseRuntimeIdentity(): RuntimeIdentity {
  const user =
    `${process.env.COCALC_RUNTIME_USER ?? DEFAULT_PROJECT_RUNTIME_USER}`.trim() ||
    DEFAULT_PROJECT_RUNTIME_USER;
  const uid = Number.parseInt(
    `${process.env.COCALC_RUNTIME_UID ?? DEFAULT_PROJECT_RUNTIME_UID}`,
    10,
  );
  const gid = Number.parseInt(
    `${process.env.COCALC_RUNTIME_GID ?? DEFAULT_PROJECT_RUNTIME_GID}`,
    10,
  );
  const home =
    `${process.env.COCALC_RUNTIME_HOME ?? DEFAULT_PROJECT_RUNTIME_HOME}`.trim() ||
    DEFAULT_PROJECT_RUNTIME_HOME;
  const shell = `${process.env.SHELL ?? ""}`.trim() || "/bin/bash";
  return {
    user,
    uid: Number.isFinite(uid) ? uid : DEFAULT_PROJECT_RUNTIME_UID,
    gid: Number.isFinite(gid) ? gid : DEFAULT_PROJECT_RUNTIME_GID,
    home,
    shell,
  };
}

function shouldBootstrapRuntimeUser(): boolean {
  const enabled = `${process.env.COCALC_RUNTIME_BOOTSTRAP ?? ""}`
    .trim()
    .toLowerCase();
  if (!["1", "true", "yes", "on"].includes(enabled)) {
    return false;
  }
  if (typeof process.getuid !== "function") {
    return false;
  }
  return process.getuid() === 0;
}

export function rewritePasswd(
  current: string,
  runtime: RuntimeIdentity,
): string {
  const lines = current
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => {
      const fields = line.split(":");
      return !(fields[0] === runtime.user || fields[2] === `${runtime.uid}`);
    });
  lines.push(
    `${runtime.user}:x:${runtime.uid}:${runtime.gid}:CoCalc User:${runtime.home}:${runtime.shell}`,
  );
  return `${lines.join("\n")}\n`;
}

export function rewriteGroup(
  current: string,
  runtime: RuntimeIdentity,
): string {
  const lines = current
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => {
      const fields = line.split(":");
      return !(fields[0] === runtime.user || fields[2] === `${runtime.gid}`);
    });
  lines.push(`${runtime.user}:x:${runtime.gid}:`);
  return `${lines.join("\n")}\n`;
}

export function rewriteShadow(
  current: string,
  runtime: RuntimeIdentity,
): string {
  const lines = current
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => line.split(":")[0] !== runtime.user);
  lines.push(
    `${runtime.user}:${DISABLED_RUNTIME_PASSWORD_HASH}:20000:0:99999:7:::`,
  );
  return `${lines.join("\n")}\n`;
}

function normalizedUbuntuMirror(raw?: string): string | undefined {
  const value = `${raw ?? ""}`.trim();
  if (!value) return;
  return value.endsWith("/") ? value : `${value}/`;
}

export function rewriteUbuntuAptSources(
  current: string,
  mirror?: string,
): string {
  const normalizedMirror = normalizedUbuntuMirror(mirror);
  if (!normalizedMirror) {
    return current;
  }
  return current
    .replaceAll("http://archive.ubuntu.com/ubuntu/", normalizedMirror)
    .replaceAll("https://archive.ubuntu.com/ubuntu/", normalizedMirror)
    .replaceAll("http://security.ubuntu.com/ubuntu/", normalizedMirror)
    .replaceAll("https://security.ubuntu.com/ubuntu/", normalizedMirror)
    .replace(GCE_UBUNTU_MIRROR_RE, normalizedMirror);
}

async function rewriteIfChanged(
  path: string,
  rewrite: (current: string) => string,
  mode?: number,
): Promise<void> {
  const current = await readFile(path, "utf8").catch((err) => {
    const message = `${err}`;
    if (
      message.includes("ENOENT") ||
      message.includes("no such file") ||
      message.includes("No such file")
    ) {
      return "";
    }
    throw err;
  });
  const next = rewrite(current);
  if (next === current) {
    return;
  }
  await writeFile(path, next, mode == null ? undefined : { mode });
}

async function rewriteTextFileIfChanged(
  path: string,
  rewrite: (current: string) => string,
  mode = 0o644,
): Promise<boolean> {
  const current = await readFile(path, "utf8").catch((err) => {
    const message = `${err}`;
    if (
      message.includes("ENOENT") ||
      message.includes("no such file") ||
      message.includes("No such file")
    ) {
      return undefined;
    }
    throw err;
  });
  if (current == null) {
    return false;
  }
  const next = rewrite(current);
  if (next === current) {
    return false;
  }
  await writeFile(path, next, { mode });
  await chmod(path, mode).catch(() => {});
  await chown(path, 0, 0).catch((err) => {
    logger.warn("unable to restore root ownership for rewritten runtime file", {
      path,
      err: `${err}`,
    });
  });
  return true;
}

async function commandExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable(
  candidates: string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await commandExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function hasCaCertificates(): Promise<boolean> {
  for (const path of [
    "/etc/ssl/certs",
    "/etc/ssl/cert.pem",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    "/etc/ssl/ca-bundle.pem",
  ]) {
    if (await pathExists(path)) {
      return true;
    }
  }
  return false;
}

async function hasLibatomic(): Promise<boolean> {
  for (const path of [
    "/lib/x86_64-linux-gnu/libatomic.so.1",
    "/usr/lib/x86_64-linux-gnu/libatomic.so.1",
    "/lib/aarch64-linux-gnu/libatomic.so.1",
    "/usr/lib/aarch64-linux-gnu/libatomic.so.1",
    "/lib64/libatomic.so.1",
    "/usr/lib64/libatomic.so.1",
  ]) {
    if (await pathExists(path)) {
      return true;
    }
  }
  return false;
}

async function runCommand(command: string, args: string[]): Promise<void> {
  logger.info("runtime bootstrap command", { command, args });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env: {
        ...process.env,
        DEBIAN_FRONTEND: process.env.DEBIAN_FRONTEND ?? "noninteractive",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16000) {
        stderr += `${chunk}`;
      }
    });
    child.stdout.on("data", () => {});
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(" ")} exited with code ${code}: ${stderr.trim()}`,
        ),
      );
    });
  });
}

async function resetOwnedDirectory(
  path: string,
  {
    mode,
    forceRemove = false,
  }: {
    mode: number;
    forceRemove?: boolean;
  },
): Promise<void> {
  if (forceRemove) {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
  await mkdir(path, { recursive: true, mode });
  await chmod(path, mode).catch(() => {});
  await chown(path, 0, 0).catch((err) => {
    logger.warn("unable to restore root ownership for runtime bootstrap path", {
      path,
      err: `${err}`,
    });
  });
}

async function repairRuntimeWritableState(): Promise<void> {
  logger.info("runtime bootstrap: repairing writable runtime state");
  await resetOwnedDirectory("/tmp", {
    mode: 0o1777,
  });
  await resetOwnedDirectory("/var/tmp", {
    mode: 0o1777,
  });
  await resetOwnedDirectory("/var/lib/apt/lists", {
    mode: 0o755,
    forceRemove: true,
  });
  await resetOwnedDirectory("/var/lib/apt/lists/auxfiles", {
    mode: 0o755,
  });
  await resetOwnedDirectory("/var/lib/apt/lists/partial", {
    mode: 0o700,
  });
  await resetOwnedDirectory("/var/cache/apt/archives", {
    mode: 0o755,
    forceRemove: true,
  });
  await resetOwnedDirectory("/var/cache/apt/archives/partial", {
    mode: 0o700,
  });
}

async function applyUbuntuAptMirrorPolicy(): Promise<void> {
  const mirror = normalizedUbuntuMirror(process.env.COCALC_APT_UBUNTU_MIRROR);
  if (!mirror) {
    return;
  }
  for (const path of [
    "/etc/apt/sources.list.d/ubuntu.sources",
    "/etc/apt/sources.list",
  ]) {
    const changed = await rewriteTextFileIfChanged(path, (current) =>
      rewriteUbuntuAptSources(current, mirror),
    );
    if (changed) {
      logger.info("runtime bootstrap: rewrote ubuntu apt sources", {
        path,
        mirror,
      });
    }
  }
}

async function getMissingRuntimePackages(): Promise<RuntimePackage[]> {
  const packages: RuntimePackage[] = [];
  if ((await findExecutable(["/usr/bin/sudo", "/bin/sudo"])) == null) {
    packages.push("sudo");
  }
  if (!(await hasCaCertificates())) {
    packages.push("ca-certificates");
  }
  if (!(await hasLibatomic())) {
    packages.push("libatomic");
  }
  return packages;
}

let runtimePackagesNotInstalled = false;

// The packages that the image lacks and that couldn't be installed when the
// project started, without those that have been added since.
export async function getRuntimePackagesNotInstalled(): Promise<
  RuntimePackage[]
> {
  if (!runtimePackagesNotInstalled) return [];
  const packages = await getMissingRuntimePackages();
  runtimePackagesNotInstalled = packages.length > 0;
  return packages;
}

// Without these packages the project itself still works, so it goes on if they
// can't be installed, e.g., because it has no internet access. The project
// status tells the user what is missing, and the next start tries again.
async function tryToInstallMissingRuntimePackages(): Promise<void> {
  try {
    await installMissingRuntimePackages();
  } catch (err) {
    runtimePackagesNotInstalled = true;
    logger.warn(
      "runtime bootstrap: starting without packages that couldn't be installed",
      { err: `${err}` },
    );
  }
}

async function installMissingRuntimePackages(): Promise<void> {
  logger.info("runtime bootstrap: checking required packages", {
    user: process.env.COCALC_RUNTIME_USER ?? DEFAULT_PROJECT_RUNTIME_USER,
  });
  const packages = await getMissingRuntimePackages();
  if (!packages.length) {
    logger.info("runtime bootstrap: required packages already present");
    return;
  }

  const packageNames = (
    packageManager: "apt-get" | "dnf" | "microdnf" | "yum" | "zypper",
  ) =>
    packages.map((name) => {
      if (name !== "libatomic") return name;
      return packageManager === "apt-get" || packageManager === "zypper"
        ? "libatomic1"
        : "libatomic";
    });

  const aptGet = await findExecutable(["/usr/bin/apt-get", "/bin/apt-get"]);
  if (aptGet) {
    const installPackages = packageNames("apt-get");
    logger.info("runtime bootstrap: installing required packages", {
      packageManager: "apt-get",
      packages: installPackages,
    });
    await runCommand(aptGet, ["update"]);
    await runCommand(aptGet, [
      "install",
      "-y",
      "--no-install-recommends",
      ...installPackages,
    ]);
    await rm("/var/lib/apt/lists", { recursive: true, force: true }).catch(
      () => {},
    );
    await mkdir("/var/lib/apt/lists/partial", { recursive: true }).catch(
      () => {},
    );
  } else {
    const dnf = await findExecutable(["/usr/bin/dnf", "/bin/dnf"]);
    const microdnf = await findExecutable([
      "/usr/bin/microdnf",
      "/bin/microdnf",
    ]);
    const yum = await findExecutable(["/usr/bin/yum", "/bin/yum"]);
    const zypper = await findExecutable(["/usr/bin/zypper", "/bin/zypper"]);
    if (dnf) {
      const installPackages = packageNames("dnf");
      logger.info("runtime bootstrap: installing required packages", {
        packageManager: "dnf",
        packages: installPackages,
      });
      await runCommand(dnf, ["install", "-y", ...installPackages]);
      await runCommand(dnf, ["clean", "all"]).catch(() => {});
    } else if (microdnf) {
      const installPackages = packageNames("microdnf");
      logger.info("runtime bootstrap: installing required packages", {
        packageManager: "microdnf",
        packages: installPackages,
      });
      await runCommand(microdnf, ["install", "-y", ...installPackages]);
      await runCommand(microdnf, ["clean", "all"]).catch(() => {});
    } else if (yum) {
      const installPackages = packageNames("yum");
      logger.info("runtime bootstrap: installing required packages", {
        packageManager: "yum",
        packages: installPackages,
      });
      await runCommand(yum, ["install", "-y", ...installPackages]);
      await runCommand(yum, ["clean", "all"]).catch(() => {});
    } else if (zypper) {
      const installPackages = packageNames("zypper");
      logger.info("runtime bootstrap: installing required packages", {
        packageManager: "zypper",
        packages: installPackages,
      });
      await runCommand(zypper, [
        "--non-interactive",
        "--gpg-auto-import-keys",
        "refresh",
      ]).catch(() => {});
      await runCommand(zypper, [
        "--non-interactive",
        "install",
        "--no-recommends",
        ...installPackages,
      ]);
      await runCommand(zypper, ["clean", "--all"]).catch(() => {});
    } else {
      throw new Error(
        `runtime bootstrap cannot install missing packages (${packages.join(", ")}): no supported package manager found`,
      );
    }
  }

  const updateCaCertificates = await findExecutable([
    "/usr/sbin/update-ca-certificates",
    "/usr/bin/update-ca-certificates",
    "/sbin/update-ca-certificates",
    "/bin/update-ca-certificates",
  ]);
  if (updateCaCertificates) {
    await runCommand(updateCaCertificates, []).catch(() => {});
  }
  const updateCaTrust = await findExecutable([
    "/usr/bin/update-ca-trust",
    "/usr/sbin/update-ca-trust",
    "/bin/update-ca-trust",
    "/sbin/update-ca-trust",
  ]);
  if (updateCaTrust) {
    await runCommand(updateCaTrust, []).catch(() => {});
  }

  const remaining = await getMissingRuntimePackages();
  if (remaining.length) {
    throw new Error(
      `runtime bootstrap failed to provision required packages: ${remaining.join(", ")}`,
    );
  }
  logger.info("runtime bootstrap: required packages are installed");
}

async function resolveRuntimeShell(preferred: string): Promise<string> {
  if (await commandExists(preferred)) {
    return preferred;
  }
  if (preferred !== "/bin/sh" && (await commandExists("/bin/sh"))) {
    return "/bin/sh";
  }
  return preferred;
}

async function configureSudo(runtime: RuntimeIdentity): Promise<void> {
  if (
    !(await commandExists("/usr/bin/sudo")) &&
    !(await commandExists("/bin/sudo"))
  ) {
    return;
  }
  const sudoersDir = "/etc/sudoers.d";
  const sudoersPath = `${sudoersDir}/cocalc-project-runtime`;
  const content = `${runtime.user} ALL=(ALL) NOPASSWD:ALL\n`;
  try {
    const current = await readFile(sudoersPath, "utf8").catch(() => null);
    if (current === content) {
      return;
    }
    await mkdir(sudoersDir, { recursive: true });
    await writeFile(sudoersPath, content, { mode: 0o440 });
    await chmod(sudoersPath, 0o440);
  } catch (err) {
    logger.warn("unable to configure sudo during runtime bootstrap", {
      user: runtime.user,
      path: sudoersPath,
      err: `${err}`,
    });
  }
}

async function ensureRootOwnership(paths: string[]): Promise<void> {
  for (const path of paths) {
    if (!(await pathExists(path))) {
      continue;
    }
    try {
      await chown(path, 0, 0);
    } catch (err) {
      logger.warn("unable to restore root ownership during runtime bootstrap", {
        path,
        err: `${err}`,
      });
    }
  }
}

async function ensureRuntimeFiles(runtime: RuntimeIdentity): Promise<void> {
  logger.info("runtime bootstrap: writing runtime identity files", {
    user: runtime.user,
    uid: runtime.uid,
    gid: runtime.gid,
    home: runtime.home,
  });
  await rewriteIfChanged("/etc/group", (current) =>
    rewriteGroup(current, runtime),
  );
  await rewriteIfChanged("/etc/passwd", (current) =>
    rewritePasswd(current, runtime),
  );
  await rewriteIfChanged(
    "/etc/shadow",
    (current) => rewriteShadow(current, runtime),
    0o600,
  );
  await chmod("/etc/shadow", 0o600).catch((err) => {
    logger.warn(
      "unable to enforce shadow permissions during runtime bootstrap",
      {
        err: `${err}`,
      },
    );
  });
  await mkdir(runtime.home, { recursive: true });
  await mkdir(dirname(runtime.home), { recursive: true });
  await configureSudo(runtime);
  await ensureRootOwnership([
    "/etc/passwd",
    "/etc/group",
    "/etc/shadow",
    "/etc/gshadow",
    "/etc/sudoers.d/cocalc-project-runtime",
  ]);
  logger.info("runtime bootstrap: runtime identity files are ready", {
    user: runtime.user,
    home: runtime.home,
  });
}

export async function prepareRuntimeUser(): Promise<
  RuntimeIdentity | undefined
> {
  if (!shouldBootstrapRuntimeUser()) {
    return undefined;
  }
  const runtime = parseRuntimeIdentity();
  runtime.shell = await resolveRuntimeShell(runtime.shell);
  logger.info("activating runtime user", {
    user: runtime.user,
    uid: runtime.uid,
    gid: runtime.gid,
    home: runtime.home,
  });
  // Always normalize shared writable state before doing any other runtime
  // bootstrap work. New project scratch mounts land on /tmp, and even when the
  // image already has sudo and CA certs installed, _apt still needs a sane
  // 1777 /tmp and root-owned apt state to verify repository metadata later.
  await repairRuntimeWritableState();
  await applyUbuntuAptMirrorPolicy();
  await tryToInstallMissingRuntimePackages();
  await ensureRuntimeFiles(runtime);
  process.env.HOME = runtime.home;
  process.env.USER = runtime.user;
  process.env.LOGNAME = runtime.user;
  process.env.COCALC_USERNAME = runtime.user;
  process.env.SHELL = runtime.shell;
  process.chdir(runtime.home);
  return runtime;
}

export function dropToRuntimeUser(runtime: RuntimeIdentity | undefined): void {
  if (runtime == null) {
    return;
  }
  if (typeof process.setgroups === "function") {
    process.setgroups([runtime.gid]);
  }
  if (
    typeof process.setgid !== "function" ||
    typeof process.setuid !== "function"
  ) {
    throw new Error("runtime user activation requires setuid/setgid support");
  }
  logger.info("runtime bootstrap: dropping privileges", {
    user: runtime.user,
    uid: runtime.uid,
    gid: runtime.gid,
  });
  process.setgid(runtime.gid);
  process.setuid(runtime.uid);
  logger.info("runtime user activated", {
    user: process.env.USER,
    uid: process.getuid?.(),
    gid: process.getgid?.(),
    home: process.env.HOME,
  });
}

export async function maybeActivateRuntimeUser(): Promise<void> {
  dropToRuntimeUser(await prepareRuntimeUser());
}
