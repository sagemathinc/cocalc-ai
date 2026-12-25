import { Button, Popconfirm } from "antd";
import { CaretRightOutlined, PauseOutlined } from "@ant-design/icons";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";

export default function VmPowerControls({
  vm,
  accountId,
  accountMode,
  onStart,
  onStop,
  disabledReason,
}: {
  vm: ComputeVm;
  accountId?: string;
  accountMode: boolean;
  onStart: () => void;
  onStop: () => void;
  /** When set, start and stop are disabled with this explanation. */
  disabledReason?: string;
}) {
  if (!accountMode && (!accountId || vm.owner_account_id !== accountId))
    return null;
  const running = vm.desired_state === "running" && vm.state !== "stopped";
  const again = !!vm.stop_unconfirmed;
  const stop = (
    <Popconfirm
      title={again ? `Stop ${vm.name} again?` : `Stop ${vm.name}?`}
      description={
        again
          ? "The provider has not confirmed that this VM stopped, so it may still be charged as running. This sends the stop again. Persistent disk charges continue."
          : "Compute and Windows license charges stop, but persistent disk charges continue."
      }
      okText="Stop VM"
      cancelText="Keep running"
      onConfirm={onStop}
    >
      <Button
        size="small"
        icon={<PauseOutlined aria-hidden />}
        disabled={
          !!disabledReason ||
          vm.state === "deleting" ||
          (vm.state === "stopping" && !again)
        }
        title={disabledReason}
      >
        {again ? "Stop again" : "Stop"}
      </Button>
    </Popconfirm>
  );
  if (running) return stop;
  const start = (
    <Button
      size="small"
      icon={<CaretRightOutlined aria-hidden />}
      disabled={
        !!disabledReason ||
        ["starting", "stopping"].includes(vm.state) ||
        ((vm.state === "deleting" || vm.desired_state === "deleted") &&
          !vm.delete_cancelable)
      }
      title={disabledReason}
      onClick={onStart}
    >
      Start
    </Button>
  );
  // (asked to stop, but the provider hasn't confirmed it)
  return again ? (
    <>
      {stop}
      {start}
    </>
  ) : (
    start
  );
}
