/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Whether code may be sent to a remote (reflect) kernel whose host is a managed
// VM: the lookup of the VM, and the decision, kernelVmReady. The notebook
// (remote-kernel-vm.tsx) keeps looking and holds runs until the VM is ready.

import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  kernelVmAlias,
  kernelVmProblem,
  listKernelVmAliases,
  listKernelVms,
  listRemoteKernelTargets,
} from "./remote-kernel-service";

// how old a successful lookup of the VM may be for code to be sent on the
// strength of it (from when it was asked for). While lookups work, a notebook
// always has one, as it looks more often: no run waits for one of its own.
export const LOOKUP_VALID_MS = 20_000;

function remoteKernelHost(
  kernel: string,
  targets: { name: string; host: string }[],
): string | undefined {
  return targets.find((t) => `reflect-${t.name}` === kernel)?.host;
}

/** The VM a reflect kernel runs on, if its host is a managed VM's alias. The
 * problem says why the VM can't be used; there is no VM, only its name, if it
 * can't be told which one the kernel runs on. Neither for any other host. */
export function vmForRemoteKernel(
  kernel: string | null | undefined,
  targets: { name: string; host: string }[],
  vms: ComputeVm[],
  aliases: Map<string, string | null>,
): { vm?: ComputeVm; name?: string; problem?: string } {
  if (!kernel?.startsWith("reflect-")) return {};
  const host = remoteKernelHost(kernel, targets);
  const vm = vms.find((vm) => kernelVmAlias(vm) === host);
  if (!vm) {
    // no VM's alias, or one of a VM that the project had
    if (!host || !aliases.has(host.toLowerCase())) return {};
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
 * instance has another generation. */
export function vmStart(
  vm: Pick<ComputeVm, "id" | "instance_generation" | "ready_at">,
): string {
  const readyAt = new Date(vm.ready_at ?? NaN).valueOf();
  return `${vm.id}/${vm.instance_generation}/${readyAt}`;
}

export interface KernelVmLook extends ReturnType<typeof vmForRemoteKernel> {
  /** when it was asked for */
  at: number;
}

interface ProjectSide {
  targets?: ReturnType<typeof listRemoteKernelTargets>;
  aliases?: ReturnType<typeof listKernelVmAliases>;
}

/** Look up the VM of a remote kernel. Throws if any part of that fails. */
export async function lookAtKernelVm(
  project_id: string,
  kernel: string,
  {
    targets = listRemoteKernelTargets(project_id),
    aliases = listKernelVmAliases(project_id),
  }: ProjectSide = {},
): Promise<KernelVmLook> {
  const at = Date.now();
  const [found, vms, known] = await Promise.all([
    targets,
    listKernelVms(project_id),
    aliases,
  ]);
  return { ...vmForRemoteKernel(kernel, found, vms, known), at };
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
    answered === vmStart(look.vm)
  );
}
