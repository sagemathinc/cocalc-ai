/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Alert, Button } from "antd";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import openSupportTab from "@cocalc/frontend/support/open";

/** For each VM whose delete the provider refuses or doesn't confirm: that it still
 * exists, what its owner is charged (`error` has both), and, once that lasts, a way to
 * support. Only for its owner. */
export default function VmDeleteFailed({
  vms,
  accountId,
  accountMode,
}: {
  vms: ComputeVm[];
  accountId?: string;
  accountMode: boolean;
}) {
  return (
    <>
      {vms
        .filter(
          (vm) =>
            (vm.delete_failed || vm.delete_waits_for_stop) &&
            (accountMode || (accountId && vm.owner_account_id === accountId)),
        )
        .map((vm) => (
          <Alert
            key={vm.id}
            showIcon
            type="error"
            title={`${vm.name} is not deleted yet`}
            description={
              <>
                <div style={{ overflowWrap: "anywhere" }}>{vm.error}</div>
                {vm.delete_needs_support && (
                  <Button
                    size="small"
                    style={{ marginTop: 8 }}
                    aria-label={`Make a support request about ${vm.name}`}
                    onClick={() =>
                      openSupportTab({
                        type: "problem",
                        subject: `VM ${vm.name} is not deleted yet`,
                        body: `VM ${vm.name} (${vm.id}): ${vm.error}`.slice(
                          0,
                          1000,
                        ),
                      })
                    }
                  >
                    Make a support request
                  </Button>
                )}
              </>
            }
            style={{ marginBottom: 12 }}
          />
        ))}
    </>
  );
}
