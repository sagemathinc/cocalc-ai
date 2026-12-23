/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Whether code may be sent to a remote (reflect) kernel whose host is a managed
// VM. The notebook (remote-kernel-vm.tsx) keeps looking and holds runs until the
// VM is ready; what has no notebook (run buttons in Markdown and chat, running a
// whole notebook to grade it) looks once, right before it sends the code. Both
// go by the same look at the VM and the same decision, kernelVmReady.

import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { withTimeout } from "@cocalc/util/async-utils";
import {
  checkVmSsh,
  kernelVmAlias,
  kernelVmProblem,
  listKernelVmAliases,
  listKernelVms,
  listRemoteKernelTargets,
  vmHostKeyChangedMessage,
} from "./remote-kernel-service";

// How old a successful lookup of the VM may be for code to be sent on the
// strength of it: all of it, the kernel's registration as well as the VM, from
// when it was asked for.
export const LOOKUP_VALID_MS = 20_000;
// How long the VMs may take to be listed: less, so that a lookup can still count
// if the project alone tells that the kernel isn't on one.
const LIST_VMS_MS = LOOKUP_VALID_MS / 2;

function remoteKernelHost(
  kernel: string,
  targets: { name: string; host: string }[],
): string | undefined {
  return targets.find((t) => `reflect-${t.name}` === kernel)?.host;
}

/** The VM a reflect kernel runs on, if its host is a managed VM's alias. The
 * problem says why the VM can't be used; there is no VM, only its name, if it
 * can't be told which one the kernel runs on, and not even that if its host isn't
 * known. None of them for any other host. */
export function vmForRemoteKernel(
  kernel: string | null | undefined,
  targets: { name: string; host: string }[],
  vms: ComputeVm[],
  aliases: Map<string, string | null>,
): { vm?: ComputeVm; name?: string; problem?: string } {
  if (!kernel?.startsWith("reflect-")) return {};
  const host = remoteKernelHost(kernel, targets);
  if (!host) {
    // it could be on any managed VM that the project has an alias of
    if (aliases.size === 0) return {};
    return {
      problem:
        "This project doesn't know the host of this kernel, so it can't be told whether that is one of its VMs. Set up the kernel again, or choose another one.",
    };
  }
  const vm = vms.find((vm) => kernelVmAlias(vm) === host);
  if (!vm) {
    // no VM's alias, or one of a VM that the project had
    if (!aliases.has(host.toLowerCase())) return {};
    return {
      name: host,
      problem: `${host}, the VM of this kernel, is no longer available to this project (it was deleted, or the project's access to it was removed).`,
    };
  }
  const problem = kernelVmProblem(vm, vms, aliases);
  return {
    name: host,
    vm: !problem || problem.identified ? vm : undefined,
    problem: problem?.message,
  };
}

/** "running", "starting", "stopping", "stopped", "failed" */
export function remoteKernelVmState(
  vm: Pick<ComputeVm, "state" | "desired_state">,
): string {
  if (vm.state === "ready" && vm.desired_state === "running") return "running";
  if (vm.desired_state === "running") return "starting";
  if (vm.state === "failed") return "failed";
  if (vm.state !== "stopped") return "stopping";
  return "stopped";
}

/** Tells the starts of a VM apart. A start sets ready_at, also if it starts the
 * same provider instance again (whose running_at stays as it was then); a new
 * instance has another generation. Without ready_at, that can't be told. */
export function vmStart(
  vm: Pick<ComputeVm, "id" | "instance_generation" | "ready_at">,
): string | undefined {
  const readyAt = new Date(vm.ready_at ?? NaN).valueOf();
  if (Number.isNaN(readyAt)) return;
  return `${vm.id}/${vm.instance_generation}/${readyAt}`;
}

export interface KernelVmLook extends ReturnType<typeof vmForRemoteKernel> {
  /** when it was asked for: the part of it that was asked first */
  at: number;
}

/** The project's remote kernels, with their hosts, and when that was asked. */
interface Registration {
  at: number;
  targets: ReturnType<typeof listRemoteKernelTargets>;
}
const registrations = new Map<string, Registration>();

/** Reading the registration runs a program in the project, so it is not read
 * with every look at the VM. All views in this browser share one answer until
 * one of them asks again; so none goes on with an older one. */
export function kernelRegistration(
  project_id: string,
  { again = false } = {},
): Registration {
  const known = registrations.get(project_id);
  if (known != null && !again) return known;
  const asked = {
    at: Date.now(),
    targets: listRemoteKernelTargets(project_id),
  };
  registrations.set(project_id, asked);
  asked.targets.catch(() => {
    if (registrations.get(project_id) === asked) {
      registrations.delete(project_id);
    }
  });
  return asked;
}

/** Look up the VM of a remote kernel, reading its registration again, too, unless
 * given.
 * Throws if any part fails, unless the project alone says that the kernel isn't
 * on a managed VM: its SSH config has no such host. */
export async function lookAtKernelVm(
  project_id: string,
  kernel: string,
  registration = kernelRegistration(project_id, { again: true }),
): Promise<KernelVmLook> {
  const at = Math.min(Date.now(), registration.at);
  const aliases = listKernelVmAliases(project_id);
  try {
    const [found, vms, known] = await Promise.all([
      registration.targets,
      withTimeout(listKernelVms(project_id), LIST_VMS_MS),
      aliases,
    ]);
    return { ...vmForRemoteKernel(kernel, found, vms, known), at };
  } catch (err) {
    const known = await aliases;
    if (known.size > 0) {
      const host = remoteKernelHost(kernel, await registration.targets);
      if (!host || known.has(host.toLowerCase())) throw err;
    }
    return { at };
  }
}

export function lookIsRecent(look: KernelVmLook | undefined): boolean {
  const age = Date.now() - (look?.at ?? NaN);
  return age >= 0 && age <= LOOKUP_VALID_MS;
}

/** The decision: whether code may be sent to the kernel's VM now. answered: the
 * start of the VM (see vmStart) that answered SSH from the project. */
export function kernelVmReady(
  look: KernelVmLook | undefined,
  answered: string | undefined,
): boolean {
  return (
    look?.vm != null &&
    lookIsRecent(look) &&
    !look.problem &&
    remoteKernelVmState(look.vm) === "running" &&
    answered != null &&
    answered === vmStart(look.vm)
  );
}

const NOT_RUN = "so the code did not run. Run it again.";

/**
 * Why code must not be sent to this kernel now, if so: for code that is run
 * without a notebook. Send the code right after this, with nothing awaited in
 * between.
 *
 * Asks nothing for a kernel that isn't remote. A remote one on a host that isn't
 * a managed VM may run; if that can't be told, the code isn't run.
 */
export async function whyNotRunOnKernel(
  project_id: string,
  kernel: string | null | undefined,
): Promise<string | undefined> {
  if (!kernel?.startsWith("reflect-")) return;
  const lookNow = async () =>
    await withTimeout(lookAtKernelVm(project_id, kernel), LOOKUP_VALID_MS);
  const notLookedUp = (err: unknown) =>
    `The VM of this kernel could not be looked up, ${NOT_RUN} (${err instanceof Error ? err.message : err})`;
  let look: KernelVmLook;
  try {
    look = await lookNow();
  } catch (err) {
    return notLookedUp(err);
  }
  const { vm, problem } = look;
  if (problem) return `${problem} So the code did not run.`;
  if (!vm) return;
  const state = remoteKernelVmState(vm);
  if (state !== "running") {
    return `${vm.name}, the VM of this kernel, is not running (${state}), so the code did not run. Run it again once the VM is up.`;
  }
  const ssh = await checkVmSsh(project_id, kernelVmAlias(vm));
  if (ssh === "host-key-changed") {
    return `${vmHostKeyChangedMessage(vm)} The code did not run.`;
  }
  if (ssh !== "ok") {
    return `${vm.name}, the VM of this kernel, did not answer SSH from this project, ${NOT_RUN}`;
  }
  // The answer is this VM's only if the name still means this VM, and this
  // start of it.
  try {
    look = await lookNow();
  } catch (err) {
    return notLookedUp(err);
  }
  if (!kernelVmReady(look, vmStart(vm))) {
    return `It could not be confirmed that the VM of this kernel is ready, ${NOT_RUN}`;
  }
}
