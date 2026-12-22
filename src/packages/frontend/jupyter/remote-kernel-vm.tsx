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
// A cell run while the VM is not running waits for it instead of failing on
// SSH (a "run gate" on the notebook's runs): for a stopped VM a dialog offers
// to start it, and the cell runs by itself once the VM is up (the kernel is
// reset first, as its old SSH connection is gone), or to choose another
// kernel. Runs that did not go through the gate (e.g. a kernel restart) get
// the same dialog, saying to run the cell again once the VM is up.
//
// A start that fails (e.g. the provider has no capacity for the machine) says
// why.
//
// A running VM stops by itself at its auto-stop time: the chip says when, and
// "+1 h" keeps it running longer.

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
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { openHostsPage } from "@cocalc/frontend/hosts/navigation";
import { providerErrorSummary } from "@cocalc/frontend/project/compute-vms";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { uuid } from "@cocalc/util/misc";
import {
  kernelVmAlias,
  listKernelVms,
  listRemoteKernelTargets,
  ownsKernelVm,
  startKernelVm,
  checkVmSsh,
  vmHostKeyChangedMessage,
} from "./remote-kernel-service";

const REFRESH_MS = 15_000;
const STARTING_REFRESH_MS = 5_000;
// how long a run waits for the first look at the kernel's VM
const FIRST_LOAD_WAIT_MS = 10_000;
// how long a VM that came up gets to answer SSH before held runs try anyway
const SSH_WAIT_MS = 4 * 60_000;
const SSH_RETRY_MS = 5_000;
// the auto-stop is shown as a warning this close to it
const AUTO_STOP_WARNING_MINUTES = 10;

const VM_GONE_MESSAGE =
  "The VM of this notebook's kernel is no longer available to this project (it was deleted, or the project's access to it was removed), so the code did not run. Choose another kernel.";

/** The kernel actions this needs (the notebook's actions). */
export interface RemoteKernelVmActions {
  halt: () => Promise<void>;
  show_select_kernel: (reason: "bad kernel" | "user request") => Promise<void>;
  /** halt, keeping the runs queued behind the run gate */
  resetKernelKeepingRuns?: () => Promise<void>;
  /** whether the kernel was started, from any browser, after this time */
  kernelStartedSince?: (time: number) => boolean;
  /** "" clears the notebook's kernel error banner */
  set_kernel_error?: (error: string) => void;
  /** hold cell runs until the gate resolves (true: run, false: drop); the
   * signal aborts when the run is dropped while it waits;
   * errorExplained: a failed run needs no generic error message */
  setRunGate?: (
    gate: (kernel: string, signal: AbortSignal) => Promise<boolean>,
    errorExplained?: (kernel: string) => Promise<boolean>,
  ) => () => void;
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

interface Props {
  project_id?: string;
  kernel?: string | null;
  actions?: RemoteKernelVmActions;
  /** the kernel is starting or busy (to catch runs that bypass the gate) */
  runRequested?: boolean;
}

export default function RemoteKernelVm({
  project_id,
  kernel,
  ...props
}: Props) {
  if (!project_id || !kernel?.startsWith("reflect-")) return null;
  // The VM's state, the held runs and the dialogs belong to one kernel: after
  // a switch, another kernel's VM must not look like this one starting up.
  return (
    <KernelVmChip
      key={`${project_id}/${kernel}`}
      project_id={project_id}
      kernel={kernel}
      {...props}
    />
  );
}

function KernelVmChip({
  project_id,
  kernel,
  actions,
  runRequested,
}: Props & { project_id: string; kernel: string }) {
  const [vm, setVm] = useState<ComputeVm>();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [askToStart, setAskToStart] = useState(false);
  const [startedAt, setStartedAt] = useState<number>();
  const [now, setNow] = useState(Date.now());
  // a start, stop or extension from here that was refused
  const [actionError, setActionError] = useState<{
    title: string;
    message: string;
  }>();
  // the VM came up and is not answering SSH from the project yet
  const [connecting, setConnecting] = useState(false);
  // runs held by the gate until the VM is up
  const waiting = useRef<((run: boolean) => void)[]>([]);
  const [waitingRuns, setWaitingRuns] = useState(0);
  // the dialogs ("stopped", "not ready") the user has answered since the VM
  // last ran, for runs that bypass the gate
  const dismissed = useRef(new Set<string>());
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const state = vm ? remoteKernelVmState(vm) : undefined;
  const latest = useRef({ vm, state, loaded, connecting });
  latest.current = { vm, state, loaded, connecting };

  const releaseRuns = (run: boolean) => {
    const held = waiting.current;
    waiting.current = [];
    setWaitingRuns(0);
    for (const resolve of held) resolve(run);
  };

  useEffect(() => {
    setLoaded(false);
    let active = true;
    // the kernel's target (a reflect call in the project) once; the VMs,
    // whose state changes, on every refresh
    let targets: Promise<{ name: string; host: string }[]> | undefined;
    const load = async () => {
      try {
        targets ??= listRemoteKernelTargets(project_id);
        const [found, vms] = await Promise.all([
          targets,
          listKernelVms(project_id),
        ]);
        if (!active) return;
        setVm(vmForRemoteKernel(kernel, found, vms));
        setLoaded(true);
      } catch {
        targets = undefined; // try again on the next refresh
        // (runs don't wait for that: without VMs here, it would never come)
        if (active) setLoaded(true);
      }
    };
    void load();
    const timer = setInterval(
      () => void load(),
      state === "starting" || state === "stopping" || waitingRuns > 0
        ? STARTING_REFRESH_MS
        : REFRESH_MS,
    );
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [project_id, kernel, refresh, state, waitingRuns > 0]);

  // The gate: a run on this kernel while its VM is not running waits for it.
  useEffect(() => {
    if (!actions?.setRunGate) return;
    let removed = false;
    const removeGate = actions.setRunGate(
      async (runKernel, signal) => {
        if (runKernel !== kernel) return true;
        const deadline = Date.now() + FIRST_LOAD_WAIT_MS;
        while (
          !latest.current.loaded &&
          !removed &&
          !signal.aborted &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (removed || signal.aborted) return false;
        const { vm, state, connecting } = latest.current;
        if (!vm || (state === "running" && !connecting)) return true;
        return await new Promise<boolean>((resolve) => {
          waiting.current.push(resolve);
          setWaitingRuns(waiting.current.length);
          signal.addEventListener("abort", () => {
            // e.g. the kernel was halted or interrupted from the toolbar
            if (!waiting.current.includes(resolve)) return;
            waiting.current = waiting.current.filter((r) => r !== resolve);
            setWaitingRuns(waiting.current.length);
            if (waiting.current.length === 0) setAskToStart(false);
            resolve(false);
          });
          // a VM that is already starting needs nothing from the user
          if (state !== "starting" && state !== "running") setAskToStart(true);
        });
      },
      async (runKernel) => {
        // A run that failed because the VM stopped (or is not reachable yet)
        // is explained here (the chip and its dialog), not by the raw SSH
        // errors. Look now: the regular refresh may not have seen it yet.
        // (A remote kernel on another host has no VM to explain anything.)
        if (runKernel !== kernel) return false;
        const { vm, state, connecting } = latest.current;
        if (vm && (state !== "running" || connecting)) return true;
        try {
          const [found, vms] = await Promise.all([
            listRemoteKernelTargets(project_id),
            listKernelVms(project_id),
          ]);
          const current = vmForRemoteKernel(kernel, found, vms);
          if (!current) return false;
          setRefresh((n) => n + 1);
          return remoteKernelVmState(current) !== "running";
        } catch {
          return false;
        }
      },
    );
    return () => {
      removed = true;
      removeGate();
      releaseRuns(false);
    };
  }, [project_id, kernel, actions]);

  // Whenever the VM comes up (started here or anywhere else), the kernel,
  // which lost its SSH connection when the VM stopped, is reset; once the VM
  // answers SSH from the project, the held runs go ahead and start it fresh.
  const previousState = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = state;
    if (state == null) {
      // the VM was deleted, or this project's access to it was removed
      setAskToStart(false);
      setStartedAt(undefined);
      if (waiting.current.length > 0) {
        actions?.set_kernel_error?.(VM_GONE_MESSAGE);
        releaseRuns(false);
      }
      return;
    }
    if (
      previous === "starting" &&
      (state === "stopped" || state === "failed")
    ) {
      // the start failed: the dialog (for held runs) says why
      setStartedAt(undefined);
      if (waiting.current.length > 0) setAskToStart(true);
    }
    if (
      previous === "running" &&
      (state === "stopping" || state === "stopped" || state === "failed")
    ) {
      // stopped by its auto-stop or elsewhere: end the kernel cleanly rather
      // than leave it retrying SSH to a server that is going away
      const held = waiting.current.length > 0;
      const end = held ? actions?.resetKernelKeepingRuns : undefined;
      void (end ?? actions?.halt)?.()
        .catch(() => undefined)
        .then(() => actions?.set_kernel_error?.(""));
      if (held) setAskToStart(true); // (it stopped before it answered SSH)
    }
    if (state !== "running") return;
    dismissed.current.clear();
    setStartedAt(undefined);
    setActionError(undefined);
    setAskToStart(false);
    // Another browser with this notebook may have seen the VM come up first
    // and be running cells already: a kernel started since is not reset.
    const readyAt = new Date(latest.current.vm?.ready_at ?? NaN).valueOf();
    const freshKernel =
      Number.isFinite(readyAt) && !!actions?.kernelStartedSince?.(readyAt);
    if (previous == null || previous === "running" || freshKernel) {
      releaseRuns(true);
      return;
    }
    // the banner's "VM is stopped" / SSH failure is over
    actions?.set_kernel_error?.("");
    setConnecting(true);
    let active = true;
    void (async () => {
      // (a plain halt would drop the runs queued behind the held one)
      await (actions?.resetKernelKeepingRuns ?? actions?.halt)?.().catch(
        () => undefined,
      );
      const alias = latest.current.vm ? kernelVmAlias(latest.current.vm) : "";
      const deadline = Date.now() + SSH_WAIT_MS;
      let hostKeyChanged = false;
      while (active && Date.now() < deadline) {
        const ssh = await checkVmSsh(project_id, alias);
        if (ssh === "ok") break;
        if (ssh === "host-key-changed") {
          hostKeyChanged = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, SSH_RETRY_MS));
      }
      if (!active) return;
      setConnecting(false);
      if (hostKeyChanged && latest.current.vm) {
        // waiting can't fix this: say why instead of a bare kernel failure
        actions?.set_kernel_error?.(vmHostKeyChangedMessage(latest.current.vm));
        releaseRuns(false);
        return;
      }
      releaseRuns(true);
    })();
    return () => {
      active = false;
      setConnecting(false);
    };
  }, [state]);

  // A start from here that failed (e.g. no capacity) may never be seen as
  // "starting": every start bumps the VM's stop_generation, so a stopped VM
  // with an error and a newer generation is that start failing.
  const startGeneration = useRef<number | undefined>(undefined);
  useEffect(() => {
    const since = startGeneration.current;
    if (since == null || !vm) return;
    if (state === "running") {
      startGeneration.current = undefined;
      return;
    }
    if (
      (vm.stop_generation ?? 0) > since &&
      (state === "stopped" || state === "failed") &&
      vm.error
    ) {
      startGeneration.current = undefined;
      setStartedAt(undefined);
      if (waiting.current.length > 0) setAskToStart(true);
    }
  }, [vm, state]);

  // minutes until the auto-stop, kept current
  const stopAt =
    state === "running" && vm?.stop_at ? new Date(vm.stop_at).valueOf() : NaN;
  useEffect(() => {
    if (!Number.isFinite(stopAt)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [stopAt]);

  // the elapsed time of a start from here
  useEffect(() => {
    if (startedAt == null || state === "running") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt, state]);

  // a run that bypassed the gate while the VM is not running: the same
  // dialog, instead of a bare SSH failure
  const dialogKind =
    state === "stopped" || state === "failed"
      ? "stopped"
      : state === "starting" || state === "stopping"
        ? "not ready"
        : undefined;
  // Only a run that starts while this is shown counts: a kernel state saved
  // as "busy" (e.g. a cell that the VM's stop cut off) is not a new run, and
  // opening the notebook must not pop up a dialog.
  const newRunRequested = useRef(false);
  const previousRunRequested = useRef(runRequested);
  useEffect(() => {
    if (runRequested && !previousRunRequested.current) {
      newRunRequested.current = true;
    }
    if (!runRequested) newRunRequested.current = false;
    previousRunRequested.current = runRequested;
  }, [runRequested]);
  useEffect(() => {
    if (!vm || !runRequested || !dialogKind) return;
    if (!newRunRequested.current) return;
    if (waiting.current.length > 0) return; // the gate's dialog covers it
    if (dismissed.current.has(dialogKind)) return;
    setAskToStart(true);
  }, [vm, runRequested, dialogKind]);
  const dismiss = () => {
    if (dialogKind) dismissed.current.add(dialogKind);
    setAskToStart(false);
  };

  // why the VM could not start
  const failure =
    (state === "stopped" || state === "failed") && vm?.error
      ? vm.error
      : undefined;

  if (!vm || !state) return null;
  // only its owner can start, stop or extend a VM
  const own = ownsKernelVm(vm);
  const failed = (title: string, err: unknown) =>
    setActionError({
      title,
      message: err instanceof Error ? err.message : String(err),
    });
  /** fromDialog: the dialog already said what happens to the cell, so a run
   * meanwhile is not asked about again */
  const start = async ({ fromDialog }: { fromDialog?: boolean } = {}) => {
    setBusy(true);
    setActionError(undefined);
    if (fromDialog) dismissed.current.add("stopped").add("not ready");
    else dismissed.current.delete("not ready");
    startGeneration.current = vm.stop_generation ?? 0;
    try {
      const completed = await runFreshAuthAction(() => startKernelVm(vm));
      if (completed) {
        setStartedAt(Date.now());
        setNow(Date.now());
      } else if (waiting.current.length > 0) {
        setAskToStart(true); // the security check was cancelled
      }
    } catch (err) {
      failed("Could not start", err);
      if (waiting.current.length > 0) setAskToStart(true);
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  };
  const stop = async () => {
    setBusy(true);
    setActionError(undefined);
    releaseRuns(false);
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
    } catch (err) {
      failed("Could not stop", err);
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  };
  // keep the VM running an hour longer than its auto-stop time
  const extend = async () => {
    setBusy(true);
    setActionError(undefined);
    try {
      const minutesLeft = Math.max(
        0,
        Math.ceil((stopAt - Date.now()) / 60_000),
      );
      await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.startVm({
          id_or_name: vm.id,
          idempotency_key: uuid(),
          browser_id: webapp_client.browser_id,
          stop_after_minutes: minutesLeft + 60,
        });
      });
    } catch (err) {
      failed("Could not extend", err);
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  };
  const minutesToStop = Number.isFinite(stopAt)
    ? Math.max(0, Math.round((stopAt - now) / 60_000))
    : undefined;
  /** close the dialog; held runs are dropped unless keepRuns */
  const closeDialog = (keepRuns = false) => {
    dismiss();
    if (!keepRuns) {
      releaseRuns(false);
      void actions?.halt().catch(() => undefined);
    }
  };
  const held = waitingRuns > 0;
  const problem = actionError?.message ?? failure;
  const problemTitle =
    actionError?.title ?? (failure ? providerErrorSummary(failure) : "");
  const problemDetails = problem ? (
    <Typography.Paragraph
      type="secondary"
      copyable={{ text: problem }}
      style={{ maxWidth: 430 }}
    >
      {problem}
    </Typography.Paragraph>
  ) : null;
  const elapsed =
    startedAt != null
      ? Math.max(0, Math.round((now - startedAt) / 1000))
      : undefined;
  const cellsWaiting = held
    ? ` · ${waitingRuns === 1 ? "a run is" : `${waitingRuns} runs are`} waiting`
    : "";
  return (
    // clicks here (and in the popups, which bubble through React portals)
    // must not also open the kernel drawer this sits in
    <span
      onClick={(event) => event.stopPropagation()}
      style={{ marginInlineStart: 8 }}
    >
      <Space size={4} wrap role="group" aria-label={`VM ${vm.name}: ${state}`}>
        <Tag
          color={
            minutesToStop != null &&
            minutesToStop <= AUTO_STOP_WARNING_MINUTES &&
            !connecting
              ? "orange"
              : STATE_COLOR[state]
          }
          style={{ marginInlineEnd: 0 }}
          title={
            minutesToStop != null
              ? `VM ${vm.name} stops by itself at ${new Date(stopAt).toLocaleTimeString()}`
              : `VM ${vm.name}`
          }
        >
          <span role="status">
            VM {state}
            {state === "running" && connecting ? " · connecting" : ""}
            {state !== "running" || connecting ? cellsWaiting : ""}
          </span>
          {state === "starting" && elapsed != null ? ` · ${elapsed} s` : ""}
          {minutesToStop != null && !connecting
            ? ` · stops in ${
                minutesToStop >= 60
                  ? `${Math.floor(minutesToStop / 60)} h ${minutesToStop % 60} min`
                  : `${minutesToStop} min`
              }`
            : ""}
        </Tag>
        {own && (state === "stopped" || state === "failed") && (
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
            title={problemTitle}
            content={problemDetails}
          >
            <Button
              danger
              size="small"
              type="link"
              style={{ paddingInline: 4 }}
              icon={<ExclamationCircleOutlined aria-hidden />}
            >
              {problemTitle}
            </Button>
          </Popover>
        )}
        {own && minutesToStop != null && (
          <Button
            size="small"
            loading={busy}
            onClick={() => void extend()}
            aria-label={`Keep ${vm.name} running 1 hour longer`}
          >
            +1 h
          </Button>
        )}
        {own && state === "running" && (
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
        {held && (state !== "running" || connecting) && (
          <Button
            size="small"
            type="link"
            style={{ paddingInline: 4 }}
            onClick={() => {
              releaseRuns(false);
              void actions?.halt().catch(() => undefined);
            }}
          >
            Cancel run
          </Button>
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
        onCancel={() => closeDialog(held && dialogKind === "not ready")}
        footer={[
          <Button
            key="kernel"
            onClick={() => {
              closeDialog();
              void actions?.show_select_kernel("user request");
            }}
          >
            Choose another kernel
          </Button>,
          own && dialogKind === "stopped" ? (
            <Button
              key="start"
              type="primary"
              loading={busy}
              onClick={() => {
                setAskToStart(false);
                if (!held) void actions?.halt().catch(() => undefined);
                void start({ fromDialog: true });
              }}
            >
              {held ? `Start ${vm.name} and run` : `Start ${vm.name}`}
            </Button>
          ) : (
            <Button key="ok" type="primary" onClick={() => closeDialog(held)}>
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
            {actionError
              ? problemTitle
              : `Its last start failed: ${problemTitle}`}
            .
          </Typography.Paragraph>
        )}
        {dialogKind === "stopped" && problemDetails}
        <Typography.Paragraph type="secondary">
          {held
            ? state === "stopping"
              ? "Once it has stopped, you can start it again here; your code runs once it is up."
              : state === "starting"
                ? "Your code runs as soon as it is up (starting usually takes about 2 minutes)."
                : own
                  ? "Start it and your code runs as soon as it is up (usually about 2 minutes)."
                  : "It belongs to another collaborator, who can start it; your code runs as soon as it is up."
            : state === "starting"
              ? "Starting usually takes about 2 minutes; run the cell again once the VM is running."
              : state === "stopping"
                ? "Once it has stopped, you can start it again here."
                : own
                  ? "Starting it usually takes about 2 minutes; run the cell again once it is running."
                  : "It belongs to another collaborator, who can start it; run the cell again once it is running."}{" "}
          Or choose another kernel, such as one in this project.
        </Typography.Paragraph>
      </Modal>
      <FreshAuthModal {...freshAuthModalProps} />
    </span>
  );
}
