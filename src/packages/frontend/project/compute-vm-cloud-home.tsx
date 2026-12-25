/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The files of VMs whose /home is kept in CoCalc's storage: when they were last saved, and
// what their owner can do if that fails.

import { Alert, Button, Flex, Popconfirm, Typography } from "antd";
import { useState, type ReactNode } from "react";
import type {
  ComputeVm,
  ComputeVmCloudHome,
} from "@cocalc/conat/hub/api/compute";
import { RelativeTimeText } from "@cocalc/frontend/components/time-ago";
import openSupportTab from "@cocalc/frontend/support/open";

const { Text } = Typography;

interface Actions {
  /** done once the VM's new state is there */
  onSave: (vm: ComputeVm) => Promise<void>;
  onStopWithoutSaving: (vm: ComputeVm) => void;
}

function When({ date }: { date: string | Date }) {
  const time = new Date(date);
  return (
    <>
      {time.toLocaleString()} (<RelativeTimeText date={time} live />)
    </>
  );
}

function SaveNow({
  vm,
  home,
  onSave,
}: {
  vm: ComputeVm;
  home: ComputeVmCloudHome;
  onSave: Actions["onSave"];
}) {
  const { save_requested } = home;
  const [asking, setAsking] = useState(false);
  const save = async () => {
    setAsking(true);
    try {
      await onSave(vm);
    } finally {
      setAsking(false);
    }
  };
  return (
    <Button
      size="small"
      disabled={save_requested || asking}
      aria-label={
        save_requested
          ? `Save requested for the files of ${vm.name}`
          : `Save now the files of ${vm.name}`
      }
      onClick={() => void save()}
    >
      {save_requested ? "Save requested" : "Save now"}
    </Button>
  );
}

/** In the list of VMs. */
export function VmCloudHomeSaves({
  vm,
  mine,
  onSave,
}: { vm: ComputeVm; mine: boolean } & Pick<Actions, "onSave">) {
  const home = vm.cloud_home;
  if (!home) return null;
  const { last_good_save_at, on_server, stop, stored_bytes } = home;
  return (
    <Flex vertical align="start" gap={4}>
      <Text type="secondary">
        {last_good_save_at ? (
          <>
            Files saved{" "}
            <RelativeTimeText date={new Date(last_good_save_at)} live />
          </>
        ) : (
          "Files not saved yet"
        )}
      </Text>
      {stored_bytes != null && (
        <Text type="secondary">
          {gb(stored_bytes)} stored
          {home.usd_per_month && `, $${home.usd_per_month} per month`}
        </Text>
      )}
      {home.restore === "running" && (
        <Text>
          Copying the files to its new server. SSH works once that is done.
        </Text>
      )}
      {home.restore === "failed" && (
        <Text type="warning">
          The files could not be copied to its new server. They are still saved.
        </Text>
      )}
      {on_server && !stop && home.failing_since && (
        <Text type="warning">The last save failed</Text>
      )}
      {stop && (stop.saved || !stop.fails) && !stop.agreed && (
        <Text>Saving the files before it stops</Text>
      )}
      {home.changes_lost && (
        <Text type="warning">What changed after that is lost</Text>
      )}
      {mine && on_server && !stop && home.waits_for !== "operator" && (
        <SaveNow vm={vm} home={home} onSave={onSave} />
      )}
    </Flex>
  );
}

/** Above the list, for each VM whose files can't be saved, so also one that can't be
 * stopped. Everyone who sees the VM is told, but only its owner can act. */
export function VmCloudHomeProblems({
  vms,
  accountId,
  accountMode,
  ...actions
}: {
  vms: ComputeVm[];
  accountId?: string;
  accountMode: boolean;
} & Actions) {
  return (
    <>
      {vms.map((vm) => {
        const mine =
          accountMode || (!!accountId && vm.owner_account_id === accountId);
        return (
          <CloudHomeProblem key={vm.id} vm={vm} mine={mine} {...actions} />
        );
      })}
    </>
  );
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

function CloudHomeProblem({
  vm,
  mine,
  onSave,
  onStopWithoutSaving,
}: { vm: ComputeVm; mine: boolean } & Actions) {
  const home = vm.cloud_home;
  if (!home) return null;
  const { stop, needs_larger_disk: disk, waits_for } = home;
  const [stopped, Stop] =
    vm.desired_state === "deleted"
      ? ["deleted", "Delete"]
      : ["stopped", "Stop"];

  if (stop?.agreed) {
    return (
      <Problem
        type="info"
        title={`${vm.name} is being ${stopped} without another save`}
      >
        {null}
      </Problem>
    );
  }

  if (stop?.saved) {
    return (
      <Problem type="info" title={`Saved. ${vm.name} is being ${stopped} now.`}>
        {null}
      </Problem>
    );
  }

  const last = home.last_good_save_at ? (
    <>
      The last good save was at <When date={home.last_good_save_at} />.
    </>
  ) : (
    <>Nothing has been saved yet.</>
  );
  const fails = stop ? stop.fails : home.lasting;
  const { failing_since } = home;
  return (
    <>
      {fails && (
        <Problem
          type="error"
          title={
            !stop
              ? `The files of ${vm.name} aren't being saved`
              : stop.unpaid && failing_since
                ? `${vm.name} will be ${stopped} without saving its files`
                : `${vm.name} is not ${stopped} yet`
          }
          actions={
            mine && (
              <>
                {waits_for === "operator" ? (
                  <Button
                    size="small"
                    aria-label={`Make a support request about the files of ${vm.name}`}
                    onClick={() =>
                      openSupportTab({
                        type: "problem",
                        subject: `The files of VM ${vm.name} can't be saved`,
                        body: `VM ${vm.name} (${vm.id}): ${home.why ?? ""}`.slice(
                          0,
                          1000,
                        ),
                      })
                    }
                  >
                    Make a support request
                  </Button>
                ) : (
                  <SaveNow vm={vm} home={home} onSave={onSave} />
                )}
                {stop && !stop.unpaid && (
                  <Popconfirm
                    title={`${Stop} ${vm.name} without saving?`}
                    description={
                      <div style={{ maxWidth: 360 }}>
                        {last}{" "}
                        {home.last_good_save_at
                          ? "Everything that changed on the VM since then is lost for good."
                          : "All files on the VM are lost for good."}
                      </div>
                    }
                    okText={`${Stop} and lose the changes`}
                    okButtonProps={{ danger: true }}
                    cancelText="Keep running"
                    onConfirm={() => onStopWithoutSaving(vm)}
                  >
                    <Button
                      danger
                      size="small"
                      aria-label={`${Stop} without saving: ${vm.name}`}
                    >
                      {Stop} without saving…
                    </Button>
                  </Popconfirm>
                )}
              </>
            )
          }
        >
          {stop && (
            <>
              {failing_since
                ? "Its files can't be saved. "
                : "Its files have to be saved once more before that, and this isn't done yet. "}
              {stop.unpaid
                ? "Nobody pays for this VM any more: CoCalc stops it within an hour, and what isn't saved by then is lost. "
                : "So that nothing is lost, it runs on, and is charged. "}
            </>
          )}
          {last}{" "}
          {!stop &&
            "What changed since then is only on the VM, and is lost if its server fails. "}
          {failing_since && (
            <>
              Saves have failed since <When date={failing_since} />.{" "}
            </>
          )}
          {home.why && <>The reason: {home.why}. </>}
          {waits_for === "owner"
            ? "This has to be fixed on the VM. After that, choose Save now, or wait: CoCalc tries again once an hour."
            : waits_for === "operator"
              ? "Only CoCalc can repair this."
              : "CoCalc goes on trying."}
        </Problem>
      )}
      {disk && (
        <Problem
          type="warning"
          title={`The next start of ${vm.name} needs a larger disk`}
        >
          Its files take {gb(disk.home_bytes)}. To start again with them, the VM
          needs a disk with room for {gb(disk.needed_bytes)}, and it has{" "}
          {gb(disk.room_bytes)}. Choose a larger disk before the next start, or
          delete files that you don't need while the VM still runs.
        </Problem>
      )}
    </>
  );
}

function Problem({
  type,
  title,
  children,
  actions,
}: {
  type: "info" | "warning" | "error";
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Alert
      showIcon
      type={type}
      title={title}
      description={
        children && (
          <>
            <div style={{ overflowWrap: "anywhere" }}>{children}</div>
            {actions && (
              <Flex wrap gap={8} style={{ marginTop: 8 }}>
                {actions}
              </Flex>
            )}
          </>
        )
      }
      style={{ marginBottom: 12 }}
    />
  );
}
