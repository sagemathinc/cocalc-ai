import { Button, Modal, Space, Typography } from "antd";
import { CloseOutlined, ReloadOutlined } from "@ant-design/icons";
import { useEffect, useRef, useState } from "react";
import type { ComponentRef } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  getHostsPageHref,
  openHostsPage,
} from "@cocalc/frontend/hosts/navigation";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import VmFundingStatus from "@cocalc/frontend/project/compute-vm-funding-status";
import VmPowerControls from "@cocalc/frontend/project/compute-vm-power-controls";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { RelativeTimeText } from "@cocalc/frontend/components/time-ago";
import { uuid } from "@cocalc/util/misc";

const STALE_MS = 120000;

export function runningVmSummary(
  vms: ComputeVm[] | undefined,
  now = Date.now(),
) {
  let running = 0;
  let unknown = vms === undefined;
  for (const vm of vms ?? []) {
    if (vm.deleted_at) continue;
    // A VM that is stopped and meant to stay stopped is not running, however
    // old its last cloud observation (one whose stop deletes the server has
    // nothing left to observe).
    if (vm.state === "stopped" && vm.desired_state === "stopped") continue;
    const observed = vm.provider_observed_at
      ? new Date(vm.provider_observed_at).valueOf()
      : NaN;
    if (
      !Number.isFinite(observed) ||
      now - observed > STALE_MS ||
      vm.provider_observation_error
    ) {
      unknown = true;
    } else if (
      vm.provider_state === "running" ||
      vm.provider_state === "starting"
    ) {
      running++;
    } else if (
      vm.provider_state !== "stopped" &&
      vm.provider_state !== "missing"
    ) {
      unknown = true;
    }
  }
  return { running, unknown };
}

export function RunningGpuIndicator({ narrow = false }: { narrow?: boolean }) {
  const accountId = useTypedRedux("account", "account_id");
  const [snapshot, setSnapshot] = useState<{
    accountId: string;
    rows: ComputeVm[];
    at: number;
  }>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [dismissedSnapshot, setDismissedSnapshot] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(Date.now);
  const trigger = useRef<ComponentRef<typeof Button>>(null);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const [actionError, setActionError] = useState<string>();
  const [busyVm, setBusyVm] = useState<string>();
  // Quick controls: start, stop, or keep a VM running an hour longer, without
  // opening the VMs page.
  const control = async (
    vm: ComputeVm,
    action: "start" | "stop" | "extend",
  ) => {
    setActionError(undefined);
    setBusyVm(vm.id);
    try {
      const api = webapp_client.conat_client.hub.compute;
      if (action === "stop") {
        await api.stopVm({ id_or_name: vm.id, idempotency_key: uuid() });
      } else {
        const stop_after_minutes =
          action === "extend" && vm.stop_at
            ? Math.max(
                0,
                Math.ceil(
                  (new Date(vm.stop_at).valueOf() - Date.now()) / 60_000,
                ),
              ) + 60
            : undefined;
        const completed = await runFreshAuthAction(async () => {
          await api.startVm({
            id_or_name: vm.id,
            idempotency_key: uuid(),
            browser_id: webapp_client.browser_id,
            ...(stop_after_minutes != null ? { stop_after_minutes } : {}),
          });
        });
        if (!completed) return;
      }
      setRefresh((value) => value + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyVm(undefined);
    }
  };
  useEffect(() => {
    setDismissedSnapshot(undefined);
    setOpen(false);
  }, [accountId]);
  useEffect(() => {
    if (!accountId) return;
    let active = true;
    let inFlight = false;
    const load = async () => {
      setNow(Date.now());
      if (inFlight) return;
      inFlight = true;
      setLoading(true);
      try {
        // No project filter: account-owned VMs across every project.
        const rows = await webapp_client.conat_client.hub.compute.listVms({});
        if (!Array.isArray(rows)) throw new Error("VM status unavailable");
        if (active) {
          setSnapshot({ accountId, rows, at: Date.now() });
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      } finally {
        inFlight = false;
        if (active) setLoading(false);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 15000);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [accountId, refresh]);
  if (!accountId) return null;
  const current = snapshot?.accountId === accountId ? snapshot : undefined;
  const summary = runningVmSummary(failed ? undefined : current?.rows, now);
  const unknown =
    summary.unknown || (current != null && now - current.at > STALE_MS);
  const label = unknown
    ? "VM status unknown"
    : `${summary.running} ${summary.running === 1 ? "VM" : "VMs"} running`;
  const runningVms = (current?.rows ?? []).filter(
    (vm) =>
      !vm.deleted_at &&
      (vm.provider_state === "running" || vm.provider_state === "starting"),
  );
  // every VM of the account, running ones first
  const accountVms = [
    ...runningVms,
    ...(current?.rows ?? []).filter(
      (vm) =>
        !vm.deleted_at && vm.state !== "deleted" && !runningVms.includes(vm),
    ),
  ];
  const reminderKey = JSON.stringify(runningVms.map((vm) => vm.id).sort());
  const expanded =
    !narrow &&
    dismissedSnapshot !== reminderKey &&
    summary.running > 0 &&
    !unknown;
  return (
    <>
      <Space size={0} style={{ flexShrink: 0 }}>
        <Button
          ref={trigger}
          size="small"
          aria-label={label}
          onClick={() => setOpen(true)}
          style={{
            marginInline: 4,
            maxWidth: expanded ? 180 : 80,
            color: summary.running > 0 ? UI_COLORS.warning : undefined,
            background: summary.running > 0 ? UI_COLORS.warningBg : undefined,
          }}
        >
          {expanded
            ? label
            : unknown
              ? "VM ?"
              : summary.running > 0
                ? `VM ${summary.running}`
                : "VM"}
        </Button>
        {expanded && (
          <Button
            size="small"
            type="text"
            icon={<CloseOutlined />}
            aria-label="Collapse VM status"
            title="Collapse VM status"
            onClick={() => {
              setDismissedSnapshot(reminderKey);
              trigger.current?.focus();
            }}
          />
        )}
      </Space>
      <Modal
        title="Account virtual machines"
        open={open}
        onCancel={() => setOpen(false)}
        modalRender={(modal) => (
          <KeyboardBoundary boundary="running-gpu">{modal}</KeyboardBoundary>
        )}
        footer={
          <Space wrap>
            <Button
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => setRefresh((value) => value + 1)}
            >
              Refresh
            </Button>
            <Button
              href={getHostsPageHref("vms")}
              onClick={(event) => {
                event.preventDefault();
                setOpen(false);
                openHostsPage("vms");
              }}
            >
              View VMs
            </Button>
            <Button
              onClick={() => {
                setOpen(false);
              }}
            >
              Close
            </Button>
          </Space>
        }
      >
        <div>
          <Typography.Paragraph role="status">{label}</Typography.Paragraph>
          {current && (
            <Typography.Paragraph>
              Last checked: {new Date(current.at).toLocaleString()}
            </Typography.Paragraph>
          )}
          <Typography.Paragraph>
            Running VMs continue to use their selected funding. Scheduled stops
            do not delete retained disks.
          </Typography.Paragraph>
          {actionError && (
            <Typography.Paragraph type="danger" role="alert">
              {actionError}
            </Typography.Paragraph>
          )}
          {accountVms.map((vm) => {
            const running = runningVms.includes(vm);
            return (
              <section
                key={vm.id}
                aria-label={`${vm.name} quick controls`}
                style={{
                  borderTop: `1px solid ${UI_COLORS.border}`,
                  paddingBlock: 12,
                }}
              >
                <div
                  style={{
                    alignItems: "center",
                    display: "flex",
                    gap: 8,
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                  }}
                >
                  <div>
                    <Typography.Text strong>{vm.name}</Typography.Text>{" "}
                    <Typography.Text type="secondary">
                      {vm.gpu_count > 0 && vm.gpu_type
                        ? `${vm.gpu_count}× ${vm.gpu_type} · `
                        : ""}
                      {running ? "running" : vm.state}
                    </Typography.Text>
                    {running &&
                      vm.stop_at &&
                      vm.desired_state === "running" && (
                        <div>
                          <Typography.Text type="secondary">
                            Auto Shutdown{" "}
                            <RelativeTimeText
                              date={new Date(vm.stop_at)}
                              live
                            />
                          </Typography.Text>
                        </div>
                      )}
                  </div>
                  <Space size={6}>
                    {running && vm.stop_at && (
                      <Button
                        size="small"
                        disabled={busyVm === vm.id}
                        onClick={() => void control(vm, "extend")}
                        aria-label={`Keep ${vm.name} running 1 hour longer`}
                      >
                        +1 hour
                      </Button>
                    )}
                    <VmPowerControls
                      vm={vm}
                      accountMode
                      accountId={accountId}
                      disabledReason={busyVm === vm.id ? "Working…" : undefined}
                      onStart={() => void control(vm, "start")}
                      onStop={() => void control(vm, "stop")}
                    />
                  </Space>
                </div>
                {running &&
                  (vm.funding_status ? (
                    <VmFundingStatus funding={vm.funding_status} compact />
                  ) : (
                    <Typography.Paragraph
                      type="secondary"
                      style={{ margin: 0 }}
                    >
                      Paid using {vm.funding_mode.replaceAll("-", " ")} funding.
                    </Typography.Paragraph>
                  ))}
              </section>
            );
          })}
        </div>
      </Modal>
      <FreshAuthModal {...freshAuthModalProps} />
    </>
  );
}
