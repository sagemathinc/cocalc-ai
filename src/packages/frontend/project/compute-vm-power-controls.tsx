import { Button, Popconfirm } from "antd";
import { CaretRightOutlined, PauseOutlined } from "@ant-design/icons";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import {
  stopKeepsHomeOnlyNote,
  CLOUD_HOME_STOP_NOTE,
  TEMPORARY_HOME_STOP_WARNING,
  vmHasCloudHome,
  vmHasTemporaryHome,
} from "./compute-vm-providers";

export default function VmPowerControls({
  vm,
  accountId,
  accountMode,
  onStart,
  onStop,
  disabledReason,
  homeGb,
}: {
  vm: ComputeVm;
  accountId?: string;
  accountMode: boolean;
  onStart: () => void;
  onStop: () => void;
  /** When set, start and stop are disabled with this explanation. */
  disabledReason?: string;
  /** Size of the VM's /home volume, for the stop confirmation. */
  homeGb?: number;
}) {
  if (!accountMode && (!accountId || vm.owner_account_id !== accountId))
    return null;
  const running = vm.desired_state === "running" && vm.state !== "stopped";
  return running ? (
    <Popconfirm
      title={`Stop ${vm.name}?`}
      description={
        vmHasTemporaryHome(vm)
          ? TEMPORARY_HOME_STOP_WARNING
          : vmHasCloudHome(vm)
            ? CLOUD_HOME_STOP_NOTE
            : (stopKeepsHomeOnlyNote(vm.provider, homeGb) ??
              "Compute and Windows license charges stop, but persistent disk charges continue.")
      }
      okText="Stop VM"
      cancelText="Keep running"
      onConfirm={onStop}
    >
      <Button
        size="small"
        icon={<PauseOutlined aria-hidden />}
        disabled={
          !!disabledReason || ["stopping", "deleting"].includes(vm.state)
        }
        title={disabledReason}
      >
        Stop
      </Button>
    </Popconfirm>
  ) : (
    <Button
      size="small"
      type="primary"
      icon={<CaretRightOutlined aria-hidden />}
      disabled={
        !!disabledReason ||
        ["starting", "stopping", "deleting"].includes(vm.state)
      }
      title={disabledReason}
      onClick={onStart}
    >
      Start
    </Button>
  );
}
