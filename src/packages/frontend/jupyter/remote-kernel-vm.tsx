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
import { Button, Modal, Popover, Space, Tag, Typography } from "antd";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { useFrameContext } from "@cocalc/frontend/frame-editors/frame-tree/frame-context";
import { openHostsPage } from "@cocalc/frontend/hosts/navigation";
import {
  isInsideKeyboardBoundary,
  KeyboardBoundary,
} from "@cocalc/frontend/keyboard/boundary";
import { providerErrorSummary } from "@cocalc/frontend/project/compute-vms";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { uuid } from "@cocalc/util/misc";
import {
  kernelVmAlias,
  kernelVmProblem,
  listKernelVmAliases,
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
// how long a VM that came up gets to answer SSH before the user is asked
// whether the held run should keep waiting
const SSH_WAIT_MS = 4 * 60_000;
// the same for a VM that was already up when the notebook was opened
const SSH_FIRST_LOOK_WAIT_MS = 30_000;
const SSH_RETRY_MS = 5_000;
// how long the VM list may still show the state before a start from here
const START_SEEN_MS = 30_000;
// the auto-stop is shown as a warning this close to it
const AUTO_STOP_WARNING_MINUTES = 10;

const VM_GONE_MESSAGE =
  "The VM of this notebook's kernel is no longer available to this project (it was deleted, or the project's access to it was removed), so the code did not run. Choose another kernel.";
const OLD_KERNEL_MESSAGE =
  "This notebook's kernel lost its connection when its VM stopped, so the code did not run. Restart the kernel, then run the code again. (Restarting the project once makes this automatic.)";

/** The kernel actions this needs (the notebook's actions). */
export interface RemoteKernelVmActions {
  halt: () => Promise<void>;
  show_select_kernel: (reason: "bad kernel" | "user request") => Promise<void>;
  /** the project's identity of the kernel, if it is running or starting */
  getLiveKernelIdentity?: () => Promise<string | undefined>;
  /** halt it, keeping held runs, only if it is still that kernel; undefined
   * if the project can't do that */
  endKernelIf?: (opts: {
    identity: string;
    kernel: string;
  }) => Promise<boolean | undefined>;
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

/** The VM a reflect kernel runs on, if its host is a managed VM's alias. The
 * problem says why the VM can't be used; there is no VM, only its name, if it
 * can't be told which one the kernel runs on. */
export function vmForRemoteKernel(
  kernel: string | null | undefined,
  targets: { name: string; host: string }[],
  vms: ComputeVm[],
  aliases: Map<string, string | null>,
): { vm?: ComputeVm; name?: string; problem?: string } {
  if (!kernel?.startsWith("reflect-")) return {};
  const host = targets.find((t) => `reflect-${t.name}` === kernel)?.host;
  const vm = vms.find((vm) => kernelVmAlias(vm) === host);
  if (!vm) return {};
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
  const [{ vm, name: vmName, problem: accessProblem }, setBound] = useState<
    ReturnType<typeof vmForRemoteKernel>
  >({});
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [askToStart, setAskToStart] = useState(false);
  const [startedAt, setStartedAt] = useState<number>();
  // a start from here that the VM list may not show yet; "at" is when the
  // server accepted it
  const [pendingStart, setPendingStart] = useState<{
    generation: number;
    at?: number;
  }>();
  const [now, setNow] = useState(Date.now());
  // a start, stop or extension from here that was refused
  const [actionError, setActionError] = useState<{
    title: string;
    message: string;
  }>();
  // The VM is up and has not answered SSH from the project yet: since it came
  // up, or since the notebook was opened. Runs wait for the answer.
  const [connecting, setConnecting] = useState<"came up" | "first look">();
  const sshDeadline = useRef(0);
  const [sshTimedOut, setSshTimedOut] = useState(false);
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

  // the kernel's target (a reflect call in the project), looked up once
  const targets = useRef<ReturnType<typeof listRemoteKernelTargets>>(undefined);
  /** The kernel's VM now. oldKernel: with the kernel's identity, if it was
   * alive while the VM was down: the VM is listed after the kernel is looked
   * at, so that is a kernel from before the VM comes up, whenever this
   * browser gets around to it. */
  const lookAtVm = async (withKernel: boolean) => {
    const live = withKernel
      ? await actions?.getLiveKernelIdentity?.()
      : undefined;
    targets.current ??= listRemoteKernelTargets(project_id);
    try {
      const [found, vms, aliases] = await Promise.all([
        targets.current,
        listKernelVms(project_id),
        listKernelVmAliases(project_id),
      ]);
      const bound = vmForRemoteKernel(kernel, found, vms, aliases);
      const down = bound.vm && remoteKernelVmState(bound.vm) !== "running";
      return { ...bound, oldKernel: down ? live : undefined };
    } catch (err) {
      targets.current = undefined;
      throw err;
    }
  };
  // the last kernel seen alive while the VM was down: it lost its connection
  const oldKernel = useRef<string | undefined>(undefined);
  /** End the kernel that lost its VM, if there is one. Automatic, so only that
   * very kernel. */
  const endOldKernel = async (): Promise<void> => {
    try {
      const { oldKernel: identity } = await lookAtVm(true);
      if (!identity) return;
      if (await actions?.endKernelIf?.({ identity, kernel })) {
        actions?.set_kernel_error?.("");
      }
    } catch {
      // the kernel is then ended when the VM comes up
    }
  };

  useEffect(() => {
    setLoaded(false);
    let active = true;
    // responses can arrive out of order: only a newer look replaces a look
    let asked = 0;
    let shown = 0;
    const load = async () => {
      const look = ++asked;
      try {
        const { state } = latest.current;
        const found = await lookAtVm(state != null && state !== "running");
        if (!active || look < shown) return;
        shown = look;
        if (found.oldKernel) oldKernel.current = found.oldKernel;
        setBound(found);
        setLoaded(true);
      } catch {
        // tried again on the next refresh; runs don't wait for that: without
        // VMs here, it would never come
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
            resolve(false);
          });
        });
      },
      async (runKernel) => {
        // A run that failed because the VM stopped (or is not reachable yet)
        // is explained here (the chip and its dialog), not by the raw SSH
        // errors. Look now: the regular refresh may not have seen it yet.
        // (A remote kernel on another host has no VM to explain anything.)
        if (runKernel !== kernel) return false;
        const { vm, state, connecting } = latest.current;
        if (vm && (state !== "running" || connecting === "came up"))
          return true;
        try {
          const { vm: current } = await lookAtVm(false);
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
  // which lost its SSH connection when the VM stopped, is reset. Held runs go
  // ahead, starting it fresh, only once the VM answers SSH from the project.
  const previousState = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = state;
    if (state !== "starting") setStartedAt(undefined);
    setPendingStart(undefined);
    if (state == null) {
      // the VM was deleted, or this project's access to it was removed
      setAskToStart(false);
      if (waiting.current.length > 0) {
        actions?.set_kernel_error?.(accessProblem ?? VM_GONE_MESSAGE);
        releaseRuns(false);
      }
      return;
    }
    if (
      previous === "running" &&
      (state === "stopping" || state === "stopped" || state === "failed")
    ) {
      // stopped by its auto-stop or elsewhere: end the kernel cleanly rather
      // than leave it retrying SSH to a server that is going away
      void endOldKernel();
    }
    if (state !== "running") return;
    dismissed.current.clear();
    setActionError(undefined);
    setAskToStart(false);
    const readyAt = new Date(latest.current.vm?.ready_at ?? NaN).valueOf();
    const cameUp = previous != null;
    // the banner's "VM is stopped" / SSH failure is over
    if (cameUp) actions?.set_kernel_error?.("");
    setConnecting(cameUp ? "came up" : "first look");
    sshDeadline.current = cameUp
      ? Date.now() + SSH_WAIT_MS
      : Math.max(
          Date.now() + SSH_FIRST_LOOK_WAIT_MS,
          (readyAt || 0) + SSH_WAIT_MS,
        );
    let active = true;
    void (async () => {
      const identity = oldKernel.current;
      oldKernel.current = undefined;
      if (
        identity &&
        (await actions?.endKernelIf?.({ identity, kernel })) === undefined &&
        (await actions?.getLiveKernelIdentity?.()) === identity
      ) {
        // (an old project) not halted by path instead: that could be another
        // kernel by now
        if (!active) return;
        setConnecting(undefined);
        if (waiting.current.length > 0) {
          actions?.set_kernel_error?.(OLD_KERNEL_MESSAGE);
          releaseRuns(false);
        }
        return;
      }
      const alias = latest.current.vm ? kernelVmAlias(latest.current.vm) : "";
      while (active) {
        const ssh = await checkVmSsh(project_id, alias);
        if (!active) return;
        if (ssh === "ok") break;
        if (ssh === "host-key-changed") {
          setConnecting(undefined);
          if (latest.current.vm && (cameUp || waiting.current.length > 0)) {
            // waiting can't fix this: say why instead of a bare kernel failure
            actions?.set_kernel_error?.(
              vmHostKeyChangedMessage(latest.current.vm),
            );
          }
          releaseRuns(false);
          return;
        }
        // still tried after that: the held run goes ahead if it answers
        setSshTimedOut(Date.now() >= sshDeadline.current);
        await new Promise((resolve) => setTimeout(resolve, SSH_RETRY_MS));
      }
      if (!active) return;
      setConnecting(undefined);
      releaseRuns(true);
    })();
    return () => {
      active = false;
      setConnecting(undefined);
      setSshTimedOut(false);
    };
  }, [state]);

  const held = waitingRuns > 0;
  const down = state === "stopped" || state === "failed";
  // A start from here is under way, though the list may still show the VM as
  // it was before: every start bumps the VM's stop_generation.
  const startPending =
    down &&
    pendingStart != null &&
    (pendingStart.at == null ||
      ((vm?.stop_generation ?? 0) <= pendingStart.generation &&
        Date.now() - pendingStart.at < START_SEEN_MS));
  // What a held run needs the user to decide. It follows from the current
  // state alone, so however the VM got there, the run never waits unseen.
  const heldPrompt =
    !held || startPending
      ? undefined
      : down
        ? "stopped"
        : state === "stopping"
          ? "stopping"
          : state === "running" && connecting && sshTimedOut
            ? "unreachable"
            : undefined;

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
  const dialogKind = down
    ? "stopped"
    : state === "starting" || state === "stopping"
      ? "not ready"
      : undefined;
  // Only a run that starts while the VM is seen to be down counts. A kernel
  // that is still busy, or was saved as busy, with a cell that the VM's stop
  // cut off is not a new run: neither a VM that stops by itself nor opening
  // the notebook pops up a dialog.
  const newRunRequested = useRef(false);
  const previousRunRequested = useRef(runRequested);
  useEffect(() => {
    if (runRequested && !previousRunRequested.current) {
      newRunRequested.current = dialogKind != null;
    }
    if (!runRequested) newRunRequested.current = false;
    previousRunRequested.current = runRequested;
  }, [runRequested]);
  useEffect(() => {
    if (!vm || !runRequested || !dialogKind) return;
    if (!newRunRequested.current) return;
    if (waiting.current.length > 0) return; // the held run's prompt covers it
    if (dismissed.current.has(dialogKind)) return;
    setAskToStart(true);
  }, [vm, runRequested, dialogKind]);
  const dismiss = () => {
    if (dialogKind) dismissed.current.add(dialogKind);
    setAskToStart(false);
  };

  // why the VM could not start
  const failure = down && vm?.error ? vm.error : undefined;

  // (not over another file: when the notebook is shown again)
  const { actions: frameActions, isVisible } = useFrameContext();
  const dialogOpen =
    isVisible && (heldPrompt != null || (askToStart && !held && !!dialogKind));
  // From before the focus is in the dialog until the dialog is gone, no key
  // reaches the notebook, whose shortcuts delete cells, say. Then the focus
  // goes back to where it was, and the shortcuts work again (unless the kernel
  // chooser opens).
  const [guardKeys, setGuardKeys] = useState(false);
  if (dialogOpen && !guardKeys) setGuardKeys(true);
  const dialogContent = useRef<HTMLDivElement>(null);
  useKeyGuard(guardKeys, dialogContent);
  useEffect(() => {
    if (!vm) setGuardKeys(false); // (the dialog is gone with the VM)
  }, [!vm]);
  const confirming = freshAuthModalProps.open;
  const giveKeysBack = () => {
    if (
      isVisible &&
      !confirming &&
      !isInsideKeyboardBoundary(document.activeElement)
    ) {
      frameActions?.focus?.();
    }
  };
  // (the security check that a start opens is not a keyboard boundary)
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirming) frameActions?.blur?.();
    else if (wasConfirming.current) giveKeysBack();
    wasConfirming.current = confirming;
  }, [confirming]);
  const choosingKernel = useRef(false);
  const afterDialogClose = () => {
    setGuardKeys(false);
    if (!choosingKernel.current) giveKeysBack();
    choosingKernel.current = false;
  };

  const vmDetails = (
    <Button
      size="small"
      type="link"
      style={{ paddingInline: 4 }}
      onClick={() => openHostsPage("vms")}
    >
      VM details
    </Button>
  );
  const barStyle = {
    alignItems: "center",
    background: UI_COLORS.inset,
    borderBottom: `1px solid ${UI_COLORS.border}`,
    display: "flex",
    padding: "4px 6px",
  } as const;
  if (!vm || !state) {
    // the kernel runs on a VM by this name, but not known which: no controls,
    // which could start (and charge for) the other one
    return accessProblem ? (
      <KeyboardBoundary style={barStyle}>
        <Space size={4} wrap role="group" aria-label={`VM ${vmName}`}>
          <Typography.Text type="warning" role="status">
            {accessProblem}
          </Typography.Text>
          {vmDetails}
        </Space>
      </KeyboardBoundary>
    ) : null;
  }
  // only its owner can start, stop or extend a VM, and not from a project
  // whose access to it doesn't work
  const own = ownsKernelVm(vm) && !accessProblem;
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
    const generation = vm.stop_generation ?? 0;
    setPendingStart({ generation });
    try {
      const completed = await runFreshAuthAction(() => startKernelVm(vm));
      if (completed) {
        setStartedAt(Date.now());
        setNow(Date.now());
      }
      setPendingStart(completed ? { generation, at: Date.now() } : undefined);
    } catch (err) {
      setPendingStart(undefined);
      failed("Could not start", err);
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
    // (the generation as shown here: the server refuses if the VM was stopped
    // or started since, also while the user confirms their identity)
    const request = {
      id_or_name: vm.id,
      extend_minutes: 60,
      stop_generation: vm.stop_generation ?? 0,
      idempotency_key: uuid(),
    };
    try {
      await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.compute.extendVmAutoStop({
          ...request,
          browser_id: webapp_client.browser_id,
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
  /** drop the held run and end a kernel that lost its VM */
  const dropRuns = () => {
    dismiss();
    releaseRuns(false);
    if (state !== "running") void endOldKernel();
  };
  const keepWaiting = () => {
    sshDeadline.current = Date.now() + SSH_WAIT_MS;
    setSshTimedOut(false);
  };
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
  const showConnecting =
    state === "running" && (connecting === "came up" || (connecting && held));
  const cellsWaiting = held
    ? ` · ${waitingRuns === 1 ? "a run is" : `${waitingRuns} runs are`} waiting`
    : "";
  return (
    <KeyboardBoundary style={barStyle}>
      <Space size={4} wrap role="group" aria-label={`VM ${vm.name}: ${state}`}>
        <Tag
          color={
            minutesToStop != null &&
            minutesToStop <= AUTO_STOP_WARNING_MINUTES &&
            !showConnecting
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
            {showConnecting ? " · connecting" : ""}
            {cellsWaiting}
          </span>
          {state === "starting" && elapsed != null ? ` · ${elapsed} s` : ""}
          {minutesToStop != null && !showConnecting
            ? ` · stops in ${
                minutesToStop >= 60
                  ? `${Math.floor(minutesToStop / 60)} h ${minutesToStop % 60} min`
                  : `${minutesToStop} min`
              }`
            : ""}
        </Tag>
        {own && down && (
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
          <ButtonPopover
            title={problemTitle}
            button={
              <Button
                danger
                size="small"
                type="link"
                style={{ paddingInline: 4 }}
                icon={<ExclamationCircleOutlined aria-hidden />}
              >
                {problemTitle}
              </Button>
            }
          >
            {() => problemDetails}
          </ButtonPopover>
        )}
        {own && minutesToStop != null && (
          <Button
            size="small"
            loading={busy}
            onClick={() => void extend()}
            aria-label={`+1 h: keep ${vm.name} running 1 hour longer`}
          >
            +1 h
          </Button>
        )}
        {own && state === "running" && (
          <ButtonPopover
            title={`Stop ${vm.name}?`}
            button={
              <Button size="small" loading={busy}>
                Stop VM
              </Button>
            }
          >
            {(close) => (
              <>
                <Typography.Paragraph>
                  The kernel stops with it.
                </Typography.Paragraph>
                <Space>
                  <Button size="small" onClick={close}>
                    Cancel
                  </Button>
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => {
                      close();
                      void stop();
                    }}
                  >
                    Stop VM
                  </Button>
                </Space>
              </>
            )}
          </ButtonPopover>
        )}
        {held && (
          <Button
            size="small"
            type="link"
            style={{ paddingInline: 4 }}
            onClick={dropRuns}
          >
            Cancel run
          </Button>
        )}
        {accessProblem && (
          <Typography.Text type="warning" role="status">
            {accessProblem}
          </Typography.Text>
        )}
        {vmDetails}
      </Space>
      <Modal
        open={dialogOpen}
        title={
          heldPrompt === "unreachable"
            ? `${vm.name} can't be reached yet`
            : `${vm.name} is ${state === "failed" ? "not running" : state}`
        }
        onCancel={dropRuns}
        afterClose={afterDialogClose}
        modalRender={(node) => (
          <KeyboardBoundary>
            <div ref={dialogContent} tabIndex={-1} style={{ outline: "none" }}>
              {node}
            </div>
          </KeyboardBoundary>
        )}
        footer={
          <Space wrap style={{ justifyContent: "flex-end" }}>
            <Button
              onClick={() => {
                choosingKernel.current = true;
                dropRuns();
                void actions?.show_select_kernel("user request");
              }}
            >
              Choose another kernel
            </Button>
            {held && <Button onClick={dropRuns}>Don&apos;t run</Button>}
            {heldPrompt === "unreachable" ? (
              <Button type="primary" onClick={keepWaiting}>
                Keep waiting
              </Button>
            ) : own && down ? (
              <Button
                type="primary"
                loading={busy}
                onClick={() => {
                  setAskToStart(false);
                  if (!held) void endOldKernel();
                  void start({ fromDialog: true });
                }}
              >
                {held ? `Start ${vm.name} and run` : `Start ${vm.name}`}
              </Button>
            ) : !held ? (
              <Button type="primary" onClick={dropRuns}>
                OK
              </Button>
            ) : null}
          </Space>
        }
      >
        {heldPrompt === "unreachable" ? (
          <>
            <Typography.Paragraph>
              This notebook&apos;s kernel runs on the VM <b>{vm.name}</b>. It is
              running, but this project could not connect to it over SSH so far,
              so your code has not run.
            </Typography.Paragraph>
            <Typography.Paragraph type="secondary">
              CoCalc keeps trying, and your code runs as soon as the VM answers.
              If it never does, look at the VM&apos;s details, or choose another
              kernel, such as one in this project.
            </Typography.Paragraph>
          </>
        ) : (
          <>
            <Typography.Paragraph>
              This notebook&apos;s kernel runs on the VM <b>{vm.name}</b>, which
              is{" "}
              {state === "starting"
                ? `still starting${elapsed != null ? ` (${elapsed} s so far)` : ""}`
                : state === "stopping"
                  ? "stopping"
                  : state === "failed"
                    ? "not running"
                    : "stopped"}
              , so the code can&apos;t run yet.
            </Typography.Paragraph>
            {down && problem && (
              <Typography.Paragraph type="danger">
                {actionError
                  ? problemTitle
                  : `Its last start failed: ${problemTitle}`}
                .
              </Typography.Paragraph>
            )}
            {down && problemDetails}
            <Typography.Paragraph type="secondary">
              {held
                ? state === "stopping"
                  ? "Once it has stopped, you can start it again here; your code runs once it is up."
                  : own
                    ? "Start it and your code runs as soon as it is up (usually about 2 minutes)."
                    : accessProblem
                      ? `${accessProblem} Your code runs once the VM is up and can be reached.`
                      : "It belongs to another collaborator, who can start it; your code runs as soon as it is up."
                : state === "starting"
                  ? "Starting usually takes about 2 minutes; run the cell again once the VM is running."
                  : state === "stopping"
                    ? "Once it has stopped, you can start it again here."
                    : own
                      ? "Starting it usually takes about 2 minutes; run the cell again once it is running."
                      : accessProblem
                        ? accessProblem
                        : "It belongs to another collaborator, who can start it; run the cell again once it is running."}{" "}
              Or choose another kernel, such as one in this project.
            </Typography.Paragraph>
          </>
        )}
      </Modal>
      <FreshAuthModal {...freshAuthModalProps} />
    </KeyboardBoundary>
  );
}

/** Keep keys pressed in an overlay (in a KeyboardBoundary) from the notebook's
 * shortcuts, which listen on the window. For a modal one, given its content,
 * also those pressed while the focus is still, or again, elsewhere. */
function useKeyGuard(active: boolean, modal?: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    if (!active) return;
    const elsewhere = (event: KeyboardEvent) => {
      if (modal == null || isInsideKeyboardBoundary(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      modal.current?.focus();
    };
    const inside = (event: KeyboardEvent) => {
      // (Escape closes the overlay by a listener on the window too)
      if (event.key !== "Escape" && isInsideKeyboardBoundary(event))
        event.stopPropagation();
    };
    window.addEventListener("keydown", elsewhere, true);
    document.addEventListener("keydown", inside);
    return () => {
      window.removeEventListener("keydown", elsewhere, true);
      document.removeEventListener("keydown", inside);
    };
  }, [active]);
}

/** A button's popover. The notebook's shortcuts don't act behind it, the focus
 * moves into it, and goes back to the button when it closes. */
function ButtonPopover({
  title,
  button,
  children,
}: {
  title: string;
  button: ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useKeyGuard(open);
  const change = (next: boolean) => {
    // (not after a click elsewhere, which moves the focus itself)
    if (!next && content.current?.contains(document.activeElement)) {
      trigger.current?.querySelector("button")?.focus();
    }
    setOpen(next);
  };
  return (
    <Popover
      trigger="click"
      open={open}
      onOpenChange={change}
      afterOpenChange={(visible) => {
        if (visible) content.current?.focus();
      }}
      title={title}
      content={
        <KeyboardBoundary>
          <div
            ref={content}
            role="dialog"
            aria-label={title}
            tabIndex={-1}
            style={{ outline: "none" }}
          >
            {children(() => change(false))}
          </div>
        </KeyboardBoundary>
      }
    >
      <span ref={trigger}>{button}</span>
    </Popover>
  );
}
