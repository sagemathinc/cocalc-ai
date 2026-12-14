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
//
// Running a cell while the VM is stopped would wait forever on SSH, so a
// dialog offers to start the VM or to choose another kernel instead; while it
// is still starting (or stopping), a dialog says to run the cell again once it
// is running.
//
// A start that fails (e.g. the provider has no capacity for the machine) says
// why, with one-click switches to machines in stock in the VM's region.

import { ExclamationCircleOutlined } from "@ant-design/icons";
import {
  Button,
  Modal,
  Popconfirm,
  Popover,
  Space,
  Tag,
  Typography,
} from "antd";
import { useEffect, useRef, useState } from "react";
import type { ComputeCatalog, ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { openHostsPage } from "@cocalc/frontend/hosts/navigation";
import {
  CapacityAlternatives,
  providerErrorSummary,
} from "@cocalc/frontend/project/compute-vms";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { uuid } from "@cocalc/util/misc";
import {
  kernelVmAlias,
  listKernelVms,
  listRemoteKernelTargets,
  startKernelVm,
} from "./remote-kernel-service";

const REFRESH_MS = 15_000;
const STARTING_REFRESH_MS = 5_000;

/** The kernel actions this needs (the notebook's actions). */
export interface RemoteKernelVmActions {
  halt: () => Promise<void>;
  show_select_kernel: (reason: "bad kernel" | "user request") => Promise<void>;
  /** "" clears the notebook's kernel error banner */
  set_kernel_error?: (error: string) => void;
}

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

const STATE_COLOR: Record<string, string | undefined> = {
  running: "green",
  starting: "blue",
  stopping: "orange",
  failed: "red",
};

export default function RemoteKernelVm({
  project_id,
  kernel,
  actions,
  runRequested,
}: {
  project_id?: string;
  kernel?: string | null;
  actions?: RemoteKernelVmActions;
  /** a cell is waiting for this kernel (to start it or to run code) */
  runRequested?: boolean;
}) {
  const [vm, setVm] = useState<ComputeVm>();
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [askToStart, setAskToStart] = useState(false);
  const [startedAt, setStartedAt] = useState<number>();
  const [now, setNow] = useState(Date.now());
  const [catalog, setCatalog] = useState<ComputeCatalog>();
  const [startError, setStartError] = useState<string>();
  // the dialogs ("stopped", "not ready") the user has answered since the VM
  // last ran
  const dismissed = useRef(new Set<string>());
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const remote = !!project_id && !!kernel?.startsWith("reflect-");
  const state = vm ? remoteKernelVmState(vm) : undefined;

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
    const timer = setInterval(
      () => void load(),
      state === "starting" || state === "stopping"
        ? STARTING_REFRESH_MS
        : REFRESH_MS,
    );
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [remote, project_id, kernel, refresh, state]);

  // Whenever the VM comes up (started here or anywhere else), the kernel,
  // which lost its SSH connection when the VM stopped, is reset so the next
  // run starts it fresh, and a stopped VM may be offered again later.
  const previousState = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = state;
    if (state !== "running") return;
    dismissed.current.clear();
    setStartedAt(undefined);
    if (previous != null && previous !== "running") {
      // the banner's "VM is stopped" / SSH failure is over
      actions?.set_kernel_error?.("");
      void actions?.halt().catch(() => undefined);
    }
  }, [state]);

  // the elapsed time of a start from here
  useEffect(() => {
    if (startedAt == null || state === "running") return;
    if (state === "failed") {
      setStartedAt(undefined);
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt, state]);

  // a run while the VM is not running: offer to start it, or say to wait,
  // instead of a bare SSH failure
  const dialogKind =
    state === "stopped" || state === "failed"
      ? "stopped"
      : state === "starting" || state === "stopping"
        ? "not ready"
        : undefined;
  useEffect(() => {
    if (!vm || !runRequested || !dialogKind) return;
    if (dismissed.current.has(dialogKind)) return;
    setAskToStart(true);
  }, [vm, runRequested, dialogKind]);
  const dismiss = () => {
    if (dialogKind) dismissed.current.add(dialogKind);
    setAskToStart(false);
  };

  // why the VM could not start; the machines in stock, for "no capacity"
  const failure =
    (state === "stopped" || state === "failed") && vm?.error
      ? vm.error
      : undefined;
  const noCapacity = !!failure && /no capacity/i.test(failure);
  useEffect(() => {
    if (!noCapacity || catalog) return;
    void webapp_client.conat_client.hub.compute
      .getCatalog({})
      .then(setCatalog)
      .catch(() => undefined);
  }, [noCapacity, catalog]);

  if (!vm || !state) return null;
  /** fromDialog: the stopped-VM dialog already said to run the cell again
   * once the VM is running, so a run meanwhile is not asked about again */
  const start = async ({
    machineType,
    fromDialog,
  }: { machineType?: string; fromDialog?: boolean } = {}) => {
    setBusy(true);
    setStartError(undefined);
    // otherwise a run while this start is under way gets the "is starting"
    // dialog, even right after the user's own stop
    if (fromDialog) dismissed.current.add("stopped").add("not ready");
    else dismissed.current.delete("not ready");
    try {
      const completed = await runFreshAuthAction(async () => {
        if (machineType && machineType !== vm.machine_type) {
          await webapp_client.conat_client.hub.compute.setVmMachineType({
            id_or_name: vm.id,
            machine_type: machineType,
            idempotency_key: uuid(),
            browser_id: webapp_client.browser_id,
          });
        }
        await startKernelVm(vm);
      });
      if (completed) {
        setStartedAt(Date.now());
        setNow(Date.now());
      }
    } catch (err) {
      setStartError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  };
  const stop = async () => {
    setBusy(true);
    try {
      // the kernel cannot outlive its VM: stop it first, cleanly; this
      // stop is the user's own, so neither its "killed" banner nor the
      // stopped-VM dialog (for a cell that was running) is news
      dismissed.current.add("stopped").add("not ready");
      await actions?.halt().catch(() => undefined);
      actions?.set_kernel_error?.("");
      await webapp_client.conat_client.hub.compute.stopVm({
        id_or_name: vm.id,
        idempotency_key: uuid(),
      });
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  };
  const problem = startError ?? failure;
  const problemDetails = (fromDialog: boolean) =>
    problem ? (
      <Space orientation="vertical" size={8} style={{ maxWidth: 430 }}>
        {noCapacity && !startError && (
          <CapacityAlternatives
            vm={vm}
            catalog={catalog}
            onSwitch={(_, machineType) => {
              if (fromDialog) {
                setAskToStart(false);
                void actions?.halt().catch(() => undefined);
              }
              void start({ machineType, fromDialog });
            }}
          />
        )}
        <Typography.Text type="secondary" copyable={{ text: problem }}>
          {problem}
        </Typography.Text>
      </Space>
    ) : null;
  const elapsed =
    startedAt != null
      ? Math.max(0, Math.round((now - startedAt) / 1000))
      : undefined;
  return (
    // clicks here (and in the popups, which bubble through React portals)
    // must not also open the kernel drawer this sits in
    <span
      onClick={(event) => event.stopPropagation()}
      style={{ marginInlineStart: 8, whiteSpace: "nowrap" }}
    >
      <Space size={4} role="group" aria-label={`VM ${vm.name}: ${state}`}>
        <Tag
          color={STATE_COLOR[state]}
          style={{ marginInlineEnd: 0 }}
          title={`VM ${vm.name}`}
        >
          VM {state}
          {state === "starting" && elapsed != null ? ` · ${elapsed} s` : ""}
        </Tag>
        {(state === "stopped" || state === "failed") && (
          <Button
            size="small"
            type="primary"
            loading={busy}
            onClick={() => void start()}
          >
            Start VM
          </Button>
        )}
        {problem && (
          <Popover
            trigger="click"
            title={
              startError ? "Could not start" : providerErrorSummary(problem)
            }
            content={problemDetails(false)}
          >
            <Button
              danger
              size="small"
              type="link"
              style={{ paddingInline: 4 }}
              icon={<ExclamationCircleOutlined aria-hidden />}
            >
              {startError ? "Could not start" : providerErrorSummary(problem)}
            </Button>
          </Popover>
        )}
        {state === "running" && (
          <Popconfirm
            title={`Stop ${vm.name}?`}
            description="The kernel stops with it."
            okText="Stop VM"
            onConfirm={() => void stop()}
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
      </Space>
      <Modal
        open={askToStart && dialogKind != null}
        title={`${vm.name} is ${state === "failed" ? "not running" : state}`}
        onCancel={() => {
          dismiss();
          void actions?.halt().catch(() => undefined);
        }}
        footer={[
          <Button
            key="kernel"
            onClick={() => {
              dismiss();
              void actions
                ?.halt()
                .catch(() => undefined)
                .finally(
                  () => void actions?.show_select_kernel("user request"),
                );
            }}
          >
            Choose another kernel
          </Button>,
          dialogKind === "stopped" ? (
            <Button
              key="start"
              type="primary"
              loading={busy}
              onClick={() => {
                setAskToStart(false);
                void actions?.halt().catch(() => undefined);
                void start({ fromDialog: true });
              }}
            >
              Start {vm.name}
            </Button>
          ) : (
            <Button
              key="ok"
              type="primary"
              onClick={() => {
                dismiss();
                void actions?.halt().catch(() => undefined);
              }}
            >
              OK
            </Button>
          ),
        ]}
      >
        <Typography.Paragraph>
          This notebook&apos;s kernel runs on the VM <b>{vm.name}</b>, which is{" "}
          {state === "starting"
            ? `still starting${elapsed != null ? ` (${elapsed} s so far)` : ""}`
            : state === "stopping"
              ? "stopping"
              : state === "failed"
                ? "not running"
                : "stopped"}
          , so the code can&apos;t run yet.
        </Typography.Paragraph>
        {dialogKind === "stopped" && problem && (
          <Typography.Paragraph type="danger">
            Its last start failed: {providerErrorSummary(problem)}.
          </Typography.Paragraph>
        )}
        {dialogKind === "stopped" && problemDetails(true)}
        <Typography.Paragraph type="secondary">
          {state === "starting"
            ? "Starting usually takes about 2 minutes; run the cell again once the VM is running."
            : state === "stopping"
              ? "Once it has stopped, you can start it again here."
              : "Starting it usually takes about 2 minutes; run the cell again once it is running."}{" "}
          Or choose another kernel, such as one in this project.
        </Typography.Paragraph>
      </Modal>
      <FreshAuthModal {...freshAuthModalProps} />
    </span>
  );
}
