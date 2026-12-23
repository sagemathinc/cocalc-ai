import { useEffect, useId, useRef, useState } from "react";
import type { InputRef } from "antd";
import {
  Alert,
  AutoComplete,
  Button,
  Checkbox,
  Form,
  Input,
  Modal,
  Radio,
  Select,
  Tabs,
} from "antd";
import RemoteKernelTargets from "./remote-kernel-targets";
import { Icon } from "@cocalc/frontend/components";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import {
  kernelVmAlias,
  kernelVmProblem,
  listKernelVmAliases,
  listKernelVms,
  listOtherKernelVms,
  ownsKernelVm,
  connectKernelVmToProject,
  startKernelVm,
  setupRemoteKernel,
  remoteSshTargets,
  probeRemoteKernel,
  suggestedEnvironment,
  isUnknownRemoteSshHost,
  type RemoteKernelProbe,
  type RemoteKernelProgressEvent,
  type RemoteKernelSetup,
} from "./remote-kernel-service";

/** What setting up a remote kernel does, for the progress line. */
export function remoteKernelSetupDescription(
  host: string,
  mode: string,
  choice: string,
  recipe?: string,
): string {
  if (mode === "existing" || choice.startsWith("/")) {
    return `Registering the existing kernel on ${host}…`;
  }
  if (recipe === "pytorch-cu128") {
    return `On ${host}: installing Python with PyTorch for CUDA 12.8 (a few GB; the first time takes about a minute), then registering the kernel…`;
  }
  return `On ${host}: installing a Python environment with Jupyter (the first time takes up to a minute), then registering the kernel…`;
}

// a setup that failed on a dropped SSH connection is retried this often
const SETUP_SSH_RETRIES = 2;
const SETUP_RETRY_MS = 10_000;
const SSH_WAIT_MS = 4 * 60_000;

/** SSH failures that a VM still coming up produces (worth waiting out). */
export function isTransientSshError(error: string): boolean {
  return /VM is not running|timed out|connection refused|no route to host|could not resolve hostname|connection closed|connection reset|network is unreachable|kex_exchange_identification|banner exchange/i.test(
    error,
  );
}

function vmHardware(vm: ComputeVm): string {
  return vm.gpu_count > 0 && vm.gpu_type
    ? `${vm.gpu_count}× ${vm.gpu_type}`
    : "CPU only";
}

export default function RemoteKernel({
  project_id,
  onRegistered,
  onRemoved,
}: {
  project_id: string;
  onRegistered: (name: string) => Promise<void>;
  onRemoved?: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // what the running setup is doing, shown while it runs
  const [setupTask, setSetupTask] = useState<{
    started: number;
    what: string;
    steps?: RemoteKernelProgressEvent[];
  }>();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!setupTask) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [setupTask]);
  const [checking, setChecking] = useState(false);
  const [vms, setVms] = useState<ComputeVm[]>([]);
  // which VM each SSH alias of the project reaches
  const [vmAliases, setVmAliases] = useState(new Map<string, string | null>());
  // VM lists can arrive out of order: an older one never replaces a newer one
  const vmLists = useRef({ asked: 0, shown: 0 });
  async function loadVms() {
    const list = ++vmLists.current.asked;
    const [rows, aliases] = await Promise.all([
      listKernelVms(project_id),
      listKernelVmAliases(project_id),
    ]);
    if (list > vmLists.current.shown) {
      vmLists.current.shown = list;
      setVms(rows);
      setVmAliases(aliases);
    }
    return { rows, aliases };
  }
  // the user's VMs this project can't use yet, and one being connected
  const [otherVms, setOtherVms] = useState<ComputeVm[]>([]);
  const [connectingVm, setConnectingVm] = useState<string>();
  const [showOtherVms, setShowOtherVms] = useState(false);
  // a VM this dialog is starting so it can be used
  const [startingVm, setStartingVm] = useState<{
    name: string;
    started: number;
    waitingForSsh?: boolean;
  }>();
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  useEffect(() => {
    if (!startingVm) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startingVm]);
  const [error, setError] = useState<string>();
  const [aliases, setAliases] = useState<string[]>([]);
  const [aliasWarning, setAliasWarning] = useState<string>();
  const [host, setHost] = useState("");
  const [probe, setProbe] = useState<RemoteKernelProbe>();
  const [choice, setChoice] = useState("python");
  const [mode, setMode] = useState("prepare");
  const [advanced, setAdvanced] = useState(false);
  const [searchPath, setSearchPath] = useState("");
  const [form] = Form.useForm<RemoteKernelSetup>();
  const formId = useId();
  const hostInput = useRef<InputRef>(null);
  const generation = useRef(0);
  const edited = useRef(new Set<string>());
  const [tab, setTab] = useState("setup");
  useEffect(() => {
    setProbe(undefined);
    setHost("");
    setChecking(false);
    setBusy(false);
    setStartingVm(undefined);
    setConnectingVm(undefined);
    return () => {
      generation.current++;
    };
  }, [project_id]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    void loadVms()
      .then(async ({ rows }) => {
        if (!active) return;
        const others = await listOtherKernelVms(project_id, rows);
        if (active) setOtherVms(others);
      })
      .catch(() => {
        // the SSH field still works without the VM list
      });
    return () => {
      active = false;
    };
  }, [open, project_id]);
  // Drop whatever this dialog is waiting for (its result is ignored), e.g. a
  // VM start: the VM still starts, but the dialog no longer waits for it.
  function supersede(): number {
    setStartingVm(undefined);
    setConnectingVm(undefined);
    setChecking(false);
    return ++generation.current;
  }
  // the VM that the user chose; its alias alone may come to mean another one
  const chosenVm = useRef<ComputeVm>(undefined);
  /** Why a VM can't be used (any more), as of now. */
  async function vmProblemNow(vm: ComputeVm) {
    const { rows, aliases } = await loadVms();
    const latest = rows.find((row) => row.id === vm.id);
    if (latest) return kernelVmProblem(latest, rows, aliases);
    return {
      message: `${vm.name} is no longer available to this project (it was deleted, or the project's access to it was removed).`,
      identified: false,
    };
  }
  // Use a managed VM: start it first if needed, then connect to its alias.
  // Its host key is trusted on first use, as the project's managed SSH config
  // (StrictHostKeyChecking accept-new) already does for this alias.
  async function connectVm(vm: ComputeVm) {
    const current = supersede();
    const alias = kernelVmAlias(vm);
    setError(undefined);
    setHost(alias);
    chosenVm.current = vm;
    setProbe(undefined);
    if (vm.state !== "ready") {
      try {
        const completed = await runFreshAuthAction(() => startKernelVm(vm));
        if (!completed || current !== generation.current) return;
        setNow(Date.now());
        setStartingVm({ name: vm.name, started: Date.now() });
        const deadline = Date.now() + 20 * 60_000;
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          if (current !== generation.current) return;
          const { rows } = await loadVms();
          const latest = rows.find((row) => row.id === vm.id);
          if (latest?.state === "ready") break;
          if (
            latest == null ||
            latest.state === "failed" ||
            (latest.state === "stopped" && latest.desired_state === "stopped")
          ) {
            throw Error(
              latest?.error
                ? `${vm.name} did not start: ${latest.error}`
                : `${vm.name} did not start.`,
            );
          }
          if (Date.now() > deadline) {
            throw Error(`${vm.name} is taking unusually long to start.`);
          }
        }
      } catch (err) {
        if (current === generation.current)
          setError(err instanceof Error ? err.message : String(err));
        return;
      } finally {
        if (current === generation.current) setStartingVm(undefined);
      }
    }
    if (current !== generation.current) return;
    // The alias must still be this very VM, not one of the same name.
    try {
      const problem = await vmProblemNow(vm);
      if (current !== generation.current) return;
      if (problem && !(problem.identified && vm.state !== "ready")) {
        setError(problem.message);
        return;
      }
    } catch (err) {
      if (current === generation.current)
        setError(err instanceof Error ? err.message : String(err));
      return;
    }
    // A VM that just became ready may not answer SSH from the project yet
    // (its address and the project's SSH config are being updated): wait for
    // it rather than failing after the first timeout.
    const deadline = Date.now() + SSH_WAIT_MS;
    setStartingVm({ name: vm.name, started: Date.now(), waitingForSsh: true });
    try {
      for (;;) {
        try {
          await probeRemoteKernel(project_id, alias, undefined, true);
          break;
        } catch (err) {
          if (
            current !== generation.current ||
            Date.now() > deadline ||
            !isTransientSshError(`${err}`)
          )
            break; // connect() below reports it
          await new Promise((resolve) => setTimeout(resolve, 5000));
          if (current !== generation.current) return;
        }
      }
    } finally {
      if (current === generation.current) setStartingVm(undefined);
    }
    if (current !== generation.current) return;
    await connect(alias, true);
  }
  // Connect one of the user's other VMs to this project, then use it.
  async function connectOtherVm(vm: ComputeVm) {
    const current = supersede();
    setError(undefined);
    setConnectingVm(vm.name);
    let connected: ComputeVm | undefined;
    try {
      const completed = await runFreshAuthAction(async () => {
        connected = await connectKernelVmToProject(project_id, vm);
      });
      if (!completed || !connected || current !== generation.current) return;
      await loadVms();
      if (current !== generation.current) return;
      setOtherVms((others) => others.filter((row) => row.id !== vm.id));
    } catch (err) {
      if (current === generation.current)
        setError(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      if (current === generation.current) setConnectingVm(undefined);
    }
    await connectVm(connected);
  }
  useEffect(() => {
    if (!open) return;
    let active = true;
    void remoteSshTargets(project_id)
      .then((result) => {
        if (!active) return;
        setAliases(result.aliases);
        setAliasWarning(result.warnings.join("\n") || undefined);
      })
      .catch((err) => {
        if (active) setAliasWarning(String(err));
      });
    return () => {
      active = false;
    };
  }, [open, project_id]);

  function defaults(
    result: RemoteKernelProbe,
    target: string,
    selection: string,
  ) {
    const values: Partial<RemoteKernelSetup> = {};
    if (!edited.current.has("name")) values.name = result.suggested_name;
    if (!edited.current.has("environment"))
      values.environment = suggestedEnvironment(
        target,
        selection,
        result.environments,
      );
    if (!edited.current.has("recipe") || result.gpu.status !== "available")
      values.recipe =
        selection === "pytorch-cu128" ? "pytorch-cu128" : "python";
    form.setFieldsValue(values);
  }
  async function connect(target = host, trustNewHost = false) {
    const current = supersede();
    setHost(target);
    setProbe(undefined);
    setChecking(true);
    setError(undefined);
    try {
      const result = await probeRemoteKernel(
        project_id,
        target,
        searchPath || undefined,
        ...(trustNewHost ? [true] : []),
      );
      if (current !== generation.current) return;
      const selected =
        probe &&
        target === host &&
        (result.kernels.some((kernel) => kernel.id === choice) ||
          choice === "python" ||
          (choice === "pytorch-cu128" && result.gpu.status === "available"))
          ? choice
          : result.gpu.status === "available"
            ? "pytorch-cu128"
            : result.kernels[0]?.id || "python";
      setProbe(result);
      setChoice(selected);
      defaults(result, target, selected);
    } catch (err) {
      if (current === generation.current)
        setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (current === generation.current) setChecking(false);
    }
  }
  function changeHost(value: string) {
    supersede();
    setHost(value);
    chosenVm.current = undefined;
    setProbe(undefined);
    setError(undefined);
  }
  async function submit(values: RemoteKernelSetup) {
    if (busy || checking || !probe) return;
    const current = supersede();
    setBusy(true);
    setError(undefined);
    try {
      if (
        mode !== "existing" &&
        !choice.startsWith("/") &&
        values.recipe === "pytorch-cu128" &&
        probe.gpu.status !== "available"
      ) {
        throw Error(
          "GPU availability must be confirmed before preparing PyTorch.",
        );
      }
      const recipe =
        mode === "existing" || choice.startsWith("/")
          ? undefined
          : values.recipe;
      setNow(Date.now());
      setSetupTask({
        started: Date.now(),
        what: remoteKernelSetupDescription(host, mode, choice, recipe),
      });
      const config = {
        ...values,
        host,
        kernel:
          mode !== "existing" && choice.startsWith("/") ? choice : undefined,
        python: mode === "existing" ? values.python : undefined,
        recipe:
          mode === "existing" || choice.startsWith("/")
            ? undefined
            : values.recipe,
      };
      // A VM that just came up can drop an SSH connection or two (e.g. its
      // firewall rules are applied a little after it runs): a setup that
      // failed that way is retried. reflect registers the target only at the
      // end and reuses an environment it completed, so a retry is safe.
      let name: string | undefined;
      for (let attempt = 1; ; attempt++) {
        try {
          // (the form may have been open for long)
          const vm = chosenVm.current;
          if (vm && kernelVmAlias(vm) === host) {
            const problem = await vmProblemNow(vm);
            if (current !== generation.current) return;
            if (problem && !problem.identified) throw Error(problem.message);
          }
          name = await setupRemoteKernel(project_id, config, (steps) => {
            if (current === generation.current)
              setSetupTask((task) => (task ? { ...task, steps } : task));
          });
          break;
        } catch (err) {
          if (
            current !== generation.current ||
            attempt > SETUP_SSH_RETRIES ||
            !isTransientSshError(`${err}`)
          ) {
            throw err;
          }
          setSetupTask((task) =>
            task
              ? {
                  ...task,
                  what: `${remoteKernelSetupDescription(host, mode, choice, recipe)} (the SSH connection dropped; retrying, attempt ${attempt + 1})`,
                }
              : task,
          );
          await new Promise((resolve) => setTimeout(resolve, SETUP_RETRY_MS));
          // closed meanwhile (e.g. the notebook): don't set anything up
          if (current !== generation.current) return;
        }
      }
      if (current !== generation.current) return;
      await onRegistered(name);
      if (current !== generation.current) return;
      setOpen(false);
    } catch (err) {
      if (current === generation.current)
        setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (current === generation.current) {
        setBusy(false);
        setSetupTask(undefined);
      }
    }
  }
  return (
    <>
      <Button
        size="small"
        icon={<Icon name="server" />}
        onClick={() => setOpen(true)}
      >
        Remote kernel
      </Button>
      <Modal
        title="Remote Jupyter kernel"
        open={open}
        footer={null}
        width={560}
        onCancel={() => {
          if (!busy) {
            supersede();
            setOpen(false);
          }
        }}
        mask={{ closable: !busy }}
        keyboard={!busy}
        closable={!busy}
        afterOpenChange={(visible) => {
          if (visible && tab === "setup") hostInput.current?.focus();
        }}
      >
        <KeyboardBoundary boundary="remote-kernel">
          <Tabs
            activeKey={tab}
            onChange={setTab}
            items={[
              { key: "setup", label: "Register", disabled: busy },
              { key: "targets", label: "Registered kernels", disabled: busy },
            ]}
          />
          {tab === "targets" && (
            <RemoteKernelTargets
              project_id={project_id}
              onRemoved={onRemoved}
            />
          )}
          <div hidden={tab !== "setup"}>
            {aliasWarning && (
              <Alert
                type="warning"
                title="SSH alias discovery"
                description={aliasWarning}
                showIcon
              />
            )}
            {vms.length > 0 && (
              <section aria-label="Your VMs" style={{ marginBottom: 16 }}>
                <div style={{ marginBottom: 8 }}>Run the kernel on your VM</div>
                {vms.map((vm) => {
                  const ready = vm.state === "ready";
                  const gpu = vmHardware(vm);
                  const problem = kernelVmProblem(vm, vms, vmAliases)?.message;
                  const usable = !problem && (ready || ownsKernelVm(vm));
                  return (
                    <div
                      key={vm.id}
                      style={{
                        alignItems: "center",
                        display: "flex",
                        gap: 8,
                        justifyContent: "space-between",
                        marginBottom: 6,
                      }}
                    >
                      <span>
                        <strong>{vm.name}</strong> · {gpu} ·{" "}
                        {ready ? "running" : vm.state}
                        {problem
                          ? `. ${problem}`
                          : usable
                            ? ""
                            : " (only its owner can start it)"}
                      </span>
                      <Button
                        size="small"
                        type={
                          host === kernelVmAlias(vm) ? "primary" : "default"
                        }
                        disabled={
                          busy ||
                          checking ||
                          !!startingVm ||
                          !!connectingVm ||
                          !usable
                        }
                        loading={startingVm?.name === vm.name}
                        onClick={() => void connectVm(vm)}
                        aria-label={
                          ready ? `Use ${vm.name}` : `Start and use ${vm.name}`
                        }
                      >
                        {ready ? "Use" : "Start and use"}
                      </Button>
                    </div>
                  );
                })}
                {startingVm && (
                  <div>
                    <span role="status">
                      {startingVm.waitingForSsh
                        ? `Waiting for SSH on ${startingVm.name} (a VM that just started can take a minute or two)`
                        : `Starting ${startingVm.name} (usually about 2 minutes)`}
                    </span>{" "}
                    ·{" "}
                    {Math.max(0, Math.round((now - startingVm.started) / 1000))}{" "}
                    s elapsed
                  </div>
                )}
              </section>
            )}
            {otherVms.length > 0 && (
              <section aria-label="Your other VMs" style={{ marginBottom: 16 }}>
                <Button
                  type="link"
                  size="small"
                  aria-expanded={showOtherVms}
                  aria-controls={`${formId}-other-vms`}
                  onClick={() => setShowOtherVms((value) => !value)}
                  style={{ paddingInline: 0 }}
                  icon={
                    <Icon name={showOtherVms ? "caret-down" : "caret-right"} />
                  }
                >
                  Your other VMs ({otherVms.length}), not connected to this
                  project
                </Button>
                <div id={`${formId}-other-vms`} hidden={!showOtherVms}>
                  <div style={{ marginBottom: 8, opacity: 0.75 }}>
                    Connecting a VM gives this project SSH access to it. You can
                    remove that access later in the VM&apos;s settings.
                  </div>
                  {otherVms.map((vm) => (
                    <div
                      key={vm.id}
                      style={{
                        alignItems: "center",
                        display: "flex",
                        gap: 8,
                        justifyContent: "space-between",
                        marginBottom: 6,
                      }}
                    >
                      <span>
                        <strong>{vm.name}</strong> · {vmHardware(vm)} ·{" "}
                        {vm.state === "ready" ? "running" : vm.state}
                      </span>
                      <Button
                        size="small"
                        disabled={
                          busy || checking || !!startingVm || !!connectingVm
                        }
                        loading={connectingVm === vm.name}
                        onClick={() => void connectOtherVm(vm)}
                        aria-label={`Connect ${vm.name} to this project and use it`}
                      >
                        Connect and use
                      </Button>
                    </div>
                  ))}
                  {connectingVm && (
                    <div role="status" aria-live="polite">
                      Connecting {connectingVm} to this project…
                    </div>
                  )}
                </div>
              </section>
            )}
            <label htmlFor={`${formId}-host`}>
              {vms.length > 0
                ? "Or an SSH destination or alias"
                : "SSH destination or alias"}
            </label>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 8,
                margin: "8px 0 16px",
              }}
            >
              <AutoComplete
                virtual={false}
                value={host}
                onChange={changeHost}
                onSelect={(value) => void connect(value)}
                disabled={busy}
                options={aliases.map((value) => ({ value }))}
                style={{ flex: "1 1 240px", minWidth: 0 }}
                filterOption={(input, option) =>
                  !!option?.value.toLowerCase().includes(input.toLowerCase())
                }
              >
                <Input
                  id={`${formId}-host`}
                  ref={hostInput}
                  placeholder="user@vm.example.com"
                  autoComplete="off"
                  onPressEnter={(event) => {
                    event.preventDefault();
                    void connect();
                  }}
                />
              </AutoComplete>
              <Button
                loading={checking}
                disabled={busy || !host.trim()}
                onClick={() => void connect()}
                icon={<Icon name="link" />}
              >
                Connect
              </Button>
            </div>
            {error && (
              <Alert
                role="alert"
                type={isUnknownRemoteSshHost(error) ? "warning" : "error"}
                showIcon
                title={
                  isUnknownRemoteSshHost(error)
                    ? "First connection to this SSH host"
                    : probe
                      ? "Remote kernel setup failed"
                      : "SSH connection or discovery failed"
                }
                description={
                  <>
                    {isUnknownRemoteSshHost(error) && (
                      <div style={{ marginBottom: 12 }}>
                        <p>
                          This project has not saved a key for this host. Trust
                          the key presented on the first connection only if you
                          recognize the destination. Its identity has not been
                          independently verified; changed keys will still be
                          rejected.
                        </p>
                        <Button
                          onClick={() => void connect(host, true)}
                          disabled={checking || busy}
                        >
                          Trust new host and connect
                        </Button>
                      </div>
                    )}
                    <div
                      style={{
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                        fontFamily: "monospace",
                      }}
                    >
                      {error}
                    </div>
                  </>
                }
                style={{ marginBottom: 12 }}
              />
            )}
            <div role="status" aria-live="polite">
              {checking
                ? "Checking SSH connection and remote kernels..."
                : null}
            </div>
            {probe && (
              <>
                <div role="status" style={{ marginBottom: 12 }}>
                  Connected: {probe.platform}
                  {probe.gpu.description ? ` · ${probe.gpu.description}` : ""}
                </div>
                {!["available", "absent"].includes(probe.gpu.status) && (
                  <Alert
                    type="warning"
                    showIcon
                    title="GPU availability not confirmed"
                    description={probe.gpu.reason}
                    style={{ marginBottom: 12 }}
                  />
                )}
                {probe.warnings.map((warning, i) => (
                  <Alert
                    key={i}
                    type="warning"
                    title={warning}
                    style={{ marginBottom: 8 }}
                  />
                ))}
                <Form
                  id={formId}
                  name={formId}
                  form={form}
                  layout="vertical"
                  disabled={busy}
                  onFinish={submit}
                  onValuesChange={(values) => {
                    for (const key of Object.keys(values))
                      edited.current.add(key);
                  }}
                >
                  {mode !== "existing" && (
                    <Form.Item label="Kernel" htmlFor={`${formId}-choice`}>
                      <Select
                        id={`${formId}-choice`}
                        value={choice}
                        onChange={(value) => {
                          setChoice(value);
                          edited.current.delete("recipe");
                          defaults(probe, host, value);
                        }}
                        options={[
                          ...probe.kernels.map((k) => ({
                            value: k.id,
                            label: `${k.display_name} (${k.language || k.name})`,
                            title: k.id,
                          })),
                          {
                            value: "python",
                            label: "Create Python environment",
                          },
                          ...(probe.gpu.status === "available"
                            ? [
                                {
                                  value: "pytorch-cu128",
                                  label:
                                    "Create GPU Python environment (PyTorch)",
                                },
                              ]
                            : []),
                        ]}
                      />
                    </Form.Item>
                  )}
                  <Checkbox
                    checked={advanced}
                    onChange={(e) => setAdvanced(e.target.checked)}
                    style={{ marginBottom: 16 }}
                  >
                    Advanced
                  </Checkbox>
                  <div hidden={!advanced}>
                    <Form.Item
                      name="name"
                      label="Kernel name"
                      rules={[
                        { required: true },
                        {
                          pattern: /^[a-zA-Z0-9_-]{1,100}$/,
                          message:
                            "Use letters, numbers, hyphens or underscores.",
                        },
                      ]}
                    >
                      <Input autoComplete="off" />
                    </Form.Item>
                    <Form.Item label="Environment">
                      <Radio.Group
                        value={mode}
                        onChange={(e) => setMode(e.target.value)}
                      >
                        <Radio value="prepare">
                          Selected kernel or prepare Python
                        </Radio>
                        <Radio value="existing">Existing Python</Radio>
                      </Radio.Group>
                    </Form.Item>
                    <Form.Item
                      name="environment"
                      label="Environment name"
                      rules={[{ required: true }]}
                    >
                      <Input autoComplete="off" />
                    </Form.Item>
                    {mode === "existing" && (
                      <Form.Item
                        name="python"
                        label="Remote Python interpreter"
                        rules={[{ required: true }]}
                      >
                        <Input placeholder="/home/user/venv/bin/python" />
                      </Form.Item>
                    )}
                    {mode !== "existing" && !choice.startsWith("/") && (
                      <Form.Item name="recipe" label="Kernel software">
                        <Select
                          options={[
                            { value: "python", label: "Python" },
                            ...(probe.gpu.status === "available"
                              ? [
                                  {
                                    value: "pytorch-cu128",
                                    label:
                                      "PyTorch 2.8 / CUDA 12.8 (NVIDIA GPU)",
                                  },
                                ]
                              : []),
                          ]}
                        />
                      </Form.Item>
                    )}
                    <Form.Item
                      label="Additional remote kernelspec directory"
                      htmlFor={`${formId}-search`}
                    >
                      <Input
                        id={`${formId}-search`}
                        value={searchPath}
                        onChange={(e) => setSearchPath(e.target.value)}
                        placeholder="/opt/venv/share/jupyter/kernels"
                      />
                    </Form.Item>
                    <Button
                      disabled={busy || checking}
                      onClick={() => void connect()}
                      icon={<Icon name="refresh" />}
                      style={{ marginBottom: 16 }}
                    >
                      Refresh discovery
                    </Button>
                  </div>
                  <div role="status" aria-live="polite">
                    {busy && setupTask ? (
                      <div style={{ marginBottom: 4 }}>
                        {setupTask.steps?.length ? (
                          <ol
                            aria-label="Setup steps"
                            style={{
                              margin: "0 0 4px",
                              paddingInlineStart: 20,
                            }}
                          >
                            {setupTask.steps.map((step, index) => {
                              const last =
                                index === setupTask.steps!.length - 1;
                              return (
                                <li
                                  key={`${step.step}-${index}`}
                                  aria-current={last ? "step" : undefined}
                                  style={{
                                    fontWeight: last ? 600 : undefined,
                                    opacity: last ? 1 : 0.7,
                                  }}
                                >
                                  {step.message}
                                  {last ? "…" : " ✓"}
                                </li>
                              );
                            })}
                          </ol>
                        ) : (
                          <div>{setupTask.what}</div>
                        )}
                      </div>
                    ) : busy ? (
                      "Preparing and registering remote kernel..."
                    ) : null}
                  </div>
                  {/* (outside the live region, which would announce it) */}
                  {busy && setupTask && (
                    <div style={{ marginBottom: 12, opacity: 0.75 }}>
                      {Math.max(
                        0,
                        Math.round((now - setupTask.started) / 1000),
                      )}{" "}
                      s elapsed
                    </div>
                  )}
                  <Button
                    type="primary"
                    htmlType="submit"
                    loading={busy}
                    icon={<Icon name="plus" />}
                  >
                    Set up kernel
                  </Button>
                </Form>
              </>
            )}
          </div>
        </KeyboardBoundary>
      </Modal>
      <FreshAuthModal {...freshAuthModalProps} />
    </>
  );
}
