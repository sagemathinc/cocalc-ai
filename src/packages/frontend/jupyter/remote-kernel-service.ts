import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  managedVmAliases,
  managedVmShortId,
} from "@cocalc/util/managed-vm-ssh-config";
import { uuid } from "@cocalc/util/misc";
import {
  readProjectDeployPublicKey,
  readSourceSshConfig,
} from "@cocalc/frontend/project/settings/project-to-project-ssh-service";

export interface RemoteKernelSetup {
  name: string;
  host: string;
  environment: string;
  python?: string;
  kernel?: string;
  recipe?: "python" | "pytorch-cu128";
}

export function remoteKernelSetupArgs(config: RemoteKernelSetup): string[] {
  for (const name of [config.name, config.environment]) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(name)) {
      throw Error(
        "Names may contain letters, numbers, hyphens and underscores.",
      );
    }
  }
  if (
    !config.host ||
    config.host.startsWith("-") ||
    /[\s\x00-\x1f]/.test(config.host)
  ) {
    throw Error("Enter an SSH destination or alias.");
  }
  const args = [
    "jupyter",
    "target",
    "add",
    config.name,
    "--json",
    "--host",
    config.host,
    "--environment",
    config.environment,
  ];
  if (config.kernel) {
    if (config.python || !config.kernel.startsWith("/"))
      throw Error("Choose an absolute remote kernelspec path");
    args.push("--kernel", config.kernel);
  } else if (config.python) {
    if (!config.python.startsWith("/"))
      throw Error("Use an absolute remote Python path.");
    args.push("--python", config.python);
  } else if (config.recipe) {
    if (!["python", "pytorch-cu128"].includes(config.recipe))
      throw Error("Unknown kernel recipe");
    args.push("--recipe", config.recipe);
  }
  return args;
}

// what is read and shown of a setup's progress, whatever wrote it
const MAX_PROGRESS_BYTES = 32_768;
const MAX_PROGRESS_STEPS = 40;
const MAX_PROGRESS_MESSAGE = 300;

export interface RemoteKernelProgressEvent {
  step: string;
  message: string;
  at: number;
}

/** The progress lines reflect appended so far (malformed lines skipped). */
export function parseRemoteKernelProgress(
  text: string,
): RemoteKernelProgressEvent[] {
  const events: RemoteKernelProgressEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event?.step === "string" && typeof event?.message === "string")
        events.push({
          step: event.step.slice(0, MAX_PROGRESS_MESSAGE),
          message: event.message.slice(0, MAX_PROGRESS_MESSAGE),
          at: Number(event.at) || 0,
        });
    } catch {
      // a line still being written, or cut off at the start
    }
  }
  return events.slice(-MAX_PROGRESS_STEPS);
}

const progressSupport = new Map<string, Promise<boolean>>();

/** Whether this project's reflect can report setup steps. */
function reflectReportsProgress(project_id: string): Promise<boolean> {
  let known = progressSupport.get(project_id);
  if (!known) {
    known = webapp_client.project_client
      .exec({
        project_id,
        command: "reflect",
        args: ["jupyter", "target", "add", "--help"],
        bash: false,
        timeout: 15,
        err_on_exit: false,
      })
      .then((result) => `${result.stdout}`.includes("--progress-file"))
      .catch(() => false);
    progressSupport.set(project_id, known);
  }
  return known;
}

export async function setupRemoteKernel(
  project_id: string,
  config: RemoteKernelSetup,
  onProgress?: (events: RemoteKernelProgressEvent[]) => void,
): Promise<string> {
  const args = remoteKernelSetupArgs(config);
  // Step-by-step progress where reflect can report it: it appends one JSON
  // line per step to a file, read here while the setup runs.
  const progressFile =
    onProgress && (await reflectReportsProgress(project_id))
      ? `/tmp/cocalc-remote-kernel-${uuid()}.jsonl`
      : undefined;
  if (progressFile) args.push("--progress-file", progressFile);
  let done = false;
  const poll = async () => {
    while (!done && progressFile) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (done) break;
      try {
        const read = await webapp_client.project_client.exec({
          project_id,
          command: "tail", // (the end: the current step)
          args: ["-c", `${MAX_PROGRESS_BYTES}`, progressFile],
          bash: false,
          timeout: 10,
          err_on_exit: false,
        });
        if (!done) onProgress?.(parseRemoteKernelProgress(`${read.stdout}`));
      } catch {
        // progress is best effort
      }
    }
  };
  void poll();
  let result;
  try {
    result = await webapp_client.project_client.exec({
      project_id,
      command: "reflect",
      args,
      bash: false,
      timeout: 600,
      err_on_exit: false,
    });
  } finally {
    done = true;
    if (progressFile) {
      void webapp_client.project_client
        .exec({
          project_id,
          command: "rm",
          args: ["-f", progressFile],
          bash: false,
          timeout: 10,
          err_on_exit: false,
        })
        .catch(() => undefined);
    }
  }
  checkRemoteKernelResult(result, config.host);
  const data = JSON.parse(result.stdout);
  if (data.kernel !== `reflect-${config.name}`)
    throw Error("Unexpected remote kernel setup response");
  return data.kernel;
}

export interface RemoteKernelTarget {
  name: string;
  host: string;
  environment: string;
  disabled?: boolean;
}

export interface RemoteKernelProbe {
  platform: string;
  suggested_name: string;
  gpu: {
    status: "available" | "absent" | "unknown" | "unavailable" | "unsupported";
    reason?: string;
    description?: string;
  };
  kernels: {
    id: string;
    name: string;
    display_name: string;
    language: string;
  }[];
  environments: { name: string; recipe: string | null }[];
  warnings: string[];
  search_paths: string[];
}

export async function remoteSshTargets(
  project_id: string,
): Promise<{ aliases: string[]; warnings: string[] }> {
  return await manage(project_id, ["ssh-targets"]);
}

export async function probeRemoteKernel(
  project_id: string,
  host: string,
  searchPath?: string,
  trustNewHost = false,
): Promise<RemoteKernelProbe> {
  if (!host || host.startsWith("-") || /[\s\x00-\x1f]/.test(host))
    throw Error("Enter an SSH destination or alias");
  return await manage(project_id, [
    "discover",
    "--host",
    host,
    ...(trustNewHost ? ["--trust-new-host"] : []),
    ...(searchPath ? ["--search-path", searchPath] : []),
  ]);
}

export const MIN_REFLECT_VERSION = "0.17.0";

export function supportsRemoteKernels(version: string): boolean {
  // Release versions only: an unrecognized development build is not a baseline.
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const parts = version.split(".").map(Number);
  const baseline = MIN_REFLECT_VERSION.split(".").map(Number);
  for (let i = 0; i < baseline.length; i++) {
    if (parts[i] !== baseline[i]) return parts[i] > baseline[i];
  }
  return true;
}

async function checkReflectVersion(project_id: string): Promise<void> {
  try {
    const result = await webapp_client.project_client.exec({
      project_id,
      command: "reflect",
      args: ["--version"],
      bash: false,
      timeout: 15,
      err_on_exit: false,
    });
    if (
      (result.exit_code == null || result.exit_code === 0) &&
      supportsRemoteKernels(result.stdout.trim())
    )
      return;
  } catch {
    // Missing executables and unavailable version responses cannot establish compatibility.
  }
  throw Error(
    `Restart your project to load the updated remote kernel tools (Reflect ${MIN_REFLECT_VERSION} or newer). If this persists, a private installation of reflect may be overriding the bundled version.`,
  );
}

export function isUnknownRemoteSshHost(error: string): boolean {
  return (
    /No [^\r\n]+ host key is known for [^\r\n]+strict checking\./.test(error) &&
    !/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(error)
  );
}

export function suggestedEnvironment(
  host: string,
  recipe: string,
  environments: RemoteKernelProbe["environments"],
): string {
  const normalized = host.replace(/[^a-zA-Z0-9_-]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "-") start++;
  while (end > start && normalized[end - 1] === "-") end--;
  const base =
    (normalized.slice(start, Math.min(end, start + 70)).toLowerCase() ||
      "remote") + (recipe === "pytorch-cu128" ? "-gpu" : "-python");
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const existing = environments.find((x) => x.name === name);
    if (!existing || existing.recipe === recipe) return name;
  }
}

async function manage(project_id: string, args: string[]): Promise<any> {
  const version = checkReflectVersion(project_id);
  const operation = manageResult(project_id, args).catch(async (err) => {
    // An obsolete executable can reject --json before its version check finishes.
    // Prefer the actionable upgrade message over that secondary CLI error.
    await version;
    throw err;
  });
  const [, result] = await Promise.all([version, operation]);
  return result;
}

async function manageResult(project_id: string, args: string[]): Promise<any> {
  const result = await webapp_client.project_client.exec({
    project_id,
    command: "reflect",
    args: ["jupyter", ...args, "--json"],
    bash: false,
    timeout: 120,
    err_on_exit: false,
  });
  const hostIndex = args.indexOf("--host");
  checkRemoteKernelResult(
    result,
    hostIndex < 0 ? undefined : args[hostIndex + 1],
  );
  return JSON.parse(result.stdout);
}

function checkRemoteKernelResult(
  result: { exit_code?: number; stderr?: string; stdout?: string },
  host?: string,
): void {
  if (result.exit_code == null || result.exit_code === 0) return;
  // Keep the actual diagnostic, not project-exec's wrapper or Node stack frames.
  const output = (result.stderr?.trim() || result.stdout?.trim() || "").split(
    /\r?\n/,
  );
  const stackStart = output.findIndex((line) => /^\s+at\s/.test(line));
  const message = (stackStart < 0 ? output : output.slice(0, stackStart))
    .join("\n")
    .replace(/^Error: /, "")
    .trim();
  const sshFailure = /^SSH operation failed \(255\):\s*/;
  if (host && sshFailure.test(message)) {
    const target = /^[a-zA-Z0-9_@.:/-]+$/.test(host)
      ? host
      : `'${host.replace(/'/g, "'\\''")}'`;
    throw Error(`~$ ssh ${target}\n${message.replace(sshFailure, "")}`);
  }
  throw Error(
    message || `Remote kernel command failed (exit ${result.exit_code}).`,
  );
}

export async function listRemoteKernelTargets(
  project_id: string,
): Promise<RemoteKernelTarget[]> {
  return await manage(project_id, ["target", "list"]);
}

export async function removeRemoteKernelTarget(
  project_id: string,
  name: string,
): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(name)) throw Error("Invalid target name");
  await manage(project_id, ["target", "remove", name, "--stop"]);
}

/** Managed VMs this project can SSH to (its own and shared ones). */
export async function listKernelVms(project_id: string): Promise<ComputeVm[]> {
  const rows = await webapp_client.conat_client.hub.compute.listProjectVms({
    project_id,
  });
  return (rows ?? []).filter(liveVm);
}

function liveVm(vm: ComputeVm): boolean {
  return !vm.deleted_at && vm.state !== "deleted" && vm.state !== "deleting";
}

/** The signed-in user's VMs that this project can't use yet: connecting one
 * gives the project SSH access to it. */
export async function listOtherKernelVms(
  project_id: string,
  connected: ComputeVm[],
): Promise<ComputeVm[]> {
  const rows = await webapp_client.conat_client.hub.compute.listVms({});
  const account_id = webapp_client.account_id;
  const ids = new Set(connected.map((vm) => vm.id));
  return (rows ?? []).filter(
    (vm) =>
      liveVm(vm) &&
      !ids.has(vm.id) &&
      vm.project_id !== project_id &&
      (!account_id || vm.owner_account_id === account_id),
  );
}

/** Give this project SSH access to one of the user's VMs (the project's
 * deploy key is authorized on the VM, and its SSH config gets an entry),
 * and wait until the project lists it. */
export async function connectKernelVmToProject(
  project_id: string,
  vm: ComputeVm,
  timeoutMs = 2 * 60_000,
): Promise<ComputeVm> {
  let publicKey = await readProjectDeployPublicKey(project_id);
  if (!publicKey?.trim()) {
    publicKey = (
      await webapp_client.conat_client.hub.projects.generateProjectSshKeySecret(
        { browser_id: webapp_client.browser_id, project_id },
      )
    ).public_key;
  }
  await webapp_client.conat_client.hub.compute.grantVmProjectAccess({
    browser_id: webapp_client.browser_id,
    id_or_name: vm.id,
    project_id,
    ssh_public_key: publicKey,
    idempotency_key: uuid(),
  });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const latest = (await listKernelVms(project_id)).find(
      (row) => row.id === vm.id,
    );
    if (latest && (latest.project_access_state ?? "ready") === "ready")
      return latest;
    if (Date.now() > deadline) {
      throw Error(
        `${vm.name} was connected to this project, but its SSH access isn't set up yet. Try again in a minute.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** Start a managed VM, keeping its saved auto-stop. */
export async function startKernelVm(vm: ComputeVm): Promise<void> {
  await webapp_client.conat_client.hub.compute.startVm({
    id_or_name: vm.id,
    idempotency_key: uuid(),
    browser_id: webapp_client.browser_id,
  });
}

/** Whether the project reaches a managed VM over SSH right now (a VM that
 * just came up may not answer yet, and the project's SSH entry for it is
 * updated shortly after it is up). */
export async function vmAnswersSsh(
  project_id: string,
  alias: string,
): Promise<boolean> {
  return (await checkVmSsh(project_id, alias)) === "ok";
}

/** Like vmAnswersSsh, but tells a VM that isn't reachable yet (worth
 * waiting for) from one whose SSH host key changed (waiting won't help:
 * the project refuses it, as it should, until the old key is removed). */
export async function checkVmSsh(
  project_id: string,
  alias: string,
): Promise<"ok" | "unreachable" | "host-key-changed"> {
  if (!alias || alias.startsWith("-") || /[\s\x00-\x1f]/.test(alias))
    return "unreachable";
  try {
    const result = await webapp_client.project_client.exec({
      project_id,
      command: "ssh",
      args: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", alias, "true"],
      bash: false,
      timeout: 30,
      err_on_exit: false,
    });
    if (result.exit_code === 0) return "ok";
    return /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(
      `${result.stderr ?? ""}`,
    )
      ? "host-key-changed"
      : "unreachable";
  } catch {
    return "unreachable";
  }
}

/** The text for a VM whose SSH host key changed. The project's known_hosts
 * names a managed VM by its host name (HostName in its managed SSH config). */
export function vmHostKeyChangedMessage(
  vm: Pick<ComputeVm, "name" | "public_hostname">,
) {
  return `The SSH host key of ${vm.name} changed, so this project refuses to connect to it (this protects you from connecting to the wrong server). If you know why it changed, remove the old key in a terminal with: ssh-keygen -R ${vm.public_hostname.toLowerCase()}`;
}

/** Whether the signed-in user owns the VM: only the owner can start, stop or
 * extend it, though every collaborator can use it from the project. */
export function ownsKernelVm(vm: Pick<ComputeVm, "owner_account_id">) {
  const { account_id } = webapp_client;
  return !account_id || vm.owner_account_id === account_id;
}

/** Which VM (by its short id) each managed SSH alias of the project reaches,
 * as its SSH config says; null for an alias for which that isn't clear. */
export async function listKernelVmAliases(
  project_id: string,
): Promise<Map<string, string | null>> {
  return managedVmAliases(await readSourceSshConfig(project_id));
}

export interface KernelVmProblem {
  message: string;
  /** the VM is the one that kernels on its alias run on, all the same */
  identified: boolean;
}

/** Why a VM can't be used for this project's kernels, if so. A VM's name,
 * which is its SSH alias, is unique only among its owner's VMs: the project's
 * SSH config says which VM the alias really reaches. */
export function kernelVmProblem(
  vm: ComputeVm,
  vms: ComputeVm[],
  aliases: Map<string, string | null>,
): KernelVmProblem | undefined {
  const alias = kernelVmAlias(vm);
  const unidentified = (message: string) => ({ message, identified: false });
  if (
    vms.some((other) => other.id !== vm.id && kernelVmAlias(other) === alias)
  ) {
    return unidentified(
      `Two VMs named ${alias} are connected to this project, which can reach only one by that name. Disconnect one of them from the project.`,
    );
  }
  const reached = aliases.get(alias);
  const access = vm.project_access_state ?? "ready";
  const identified = reached === managedVmShortId(vm.id);
  if (access === "pending" && (identified || reached === undefined)) {
    return {
      message: `This project's SSH access to ${alias} is still being set up.`,
      identified,
    };
  }
  if (reached === undefined) {
    return unidentified(
      `This project's SSH config has no entry for ${alias}, so it can't reach that VM.`,
    );
  }
  if (reached === null) {
    return unidentified(
      `This project's SSH config configures ${alias} in more than one place, so it isn't clear which machine it reaches.`,
    );
  }
  if (!identified) {
    return unidentified(
      `In this project's SSH config, ${alias} is another VM of the same name.`,
    );
  }
  if (access !== "ready") {
    return {
      message: `This project's SSH access to ${alias} isn't working and is being retried; see the VM's project access.`,
      identified,
    };
  }
}

/** The SSH alias the project's managed config gives a VM. */
export function kernelVmAlias(vm: Pick<ComputeVm, "ssh_alias" | "name">) {
  return vm.ssh_alias || vm.name;
}
