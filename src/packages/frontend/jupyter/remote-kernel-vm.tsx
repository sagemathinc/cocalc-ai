/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The managed VM behind a remote (reflect) kernel, next to the kernel name in
// a notebook: its state, Start / Stop, and a link to the VMs page, so a
// student never has to leave the notebook to bring the kernel's VM up.
//
// A kernel "reflect-<target>" runs on the target's SSH host; when that host is
// the managed SSH alias of one of the project's VMs, that VM is shown.

import { Button, Popconfirm, Space, Tag } from "antd";
import { useEffect, useState } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { openHostsPage } from "@cocalc/frontend/hosts/navigation";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { uuid } from "@cocalc/util/misc";
import {
  kernelVmAlias,
  listKernelVms,
  listRemoteKernelTargets,
  startKernelVm,
} from "./remote-kernel-service";

const REFRESH_MS = 15_000;

/** The VM a reflect kernel runs on, if its host is a managed VM's alias. */
export function vmForRemoteKernel(
  kernel: string | null | undefined,
  targets: { name: string; host: string }[],
  vms: ComputeVm[],
): ComputeVm | undefined {
  if (!kernel?.startsWith("reflect-")) return undefined;
  const target = targets.find((t) => `reflect-${t.name}` === kernel);
  if (!target) return undefined;
  return vms.find((vm) => kernelVmAlias(vm) === target.host);
}

function stateLabel(vm: ComputeVm): { text: string; color?: string } {
  if (vm.state === "ready") return { text: "running", color: "green" };
  if (vm.desired_state === "running")
    return { text: "starting", color: "blue" };
  if (vm.state === "failed") return { text: "failed", color: "red" };
  return { text: vm.state };
}

export default function RemoteKernelVm({
  project_id,
  kernel,
}: {
  project_id?: string;
  kernel?: string | null;
}) {
  const [vm, setVm] = useState<ComputeVm>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const remote = !!project_id && !!kernel?.startsWith("reflect-");

  useEffect(() => {
    if (!remote) {
      setVm(undefined);
      return;
    }
    let active = true;
    // the kernel's target (a reflect call in the project) once; the VMs,
    // whose state changes, on every refresh
    let targets: Promise<{ name: string; host: string }[]> | undefined;
    const load = async () => {
      try {
        targets ??= listRemoteKernelTargets(project_id!);
        const [found, vms] = await Promise.all([
          targets,
          listKernelVms(project_id!),
        ]);
        if (active) setVm(vmForRemoteKernel(kernel, found, vms));
      } catch {
        targets = undefined; // try again on the next refresh
      }
    };
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [remote, project_id, kernel, refresh]);

  if (!vm) return null;
  const { text, color } = stateLabel(vm);
  const running = vm.state === "ready" || vm.desired_state === "running";
  const act = async (start: boolean) => {
    setBusy(true);
    try {
      if (start) {
        await runFreshAuthAction(() => startKernelVm(vm));
      } else {
        await webapp_client.conat_client.hub.compute.stopVm({
          id_or_name: vm.id,
          idempotency_key: uuid(),
        });
      }
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  };
  return (
    <Space
      size={4}
      role="group"
      aria-label={`VM ${vm.name}: ${text}`}
      style={{ marginInlineStart: 8, whiteSpace: "nowrap" }}
    >
      <Tag color={color} style={{ marginInlineEnd: 0 }}>
        VM {vm.name}: {text}
      </Tag>
      {!running && (
        <Button
          size="small"
          type="primary"
          loading={busy}
          onClick={() => void act(true)}
        >
          Start VM
        </Button>
      )}
      {vm.state === "ready" && (
        <Popconfirm
          title={`Stop ${vm.name}?`}
          description="The kernel stops with it."
          okText="Stop VM"
          onConfirm={() => void act(false)}
        >
          <Button size="small" loading={busy}>
            Stop VM
          </Button>
        </Popconfirm>
      )}
      <Button
        size="small"
        type="link"
        style={{ paddingInline: 4 }}
        onClick={() => openHostsPage("vms")}
      >
        VM details
      </Button>
      <FreshAuthModal {...freshAuthModalProps} />
    </Space>
  );
}
