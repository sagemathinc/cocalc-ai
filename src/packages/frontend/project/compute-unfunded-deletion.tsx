/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Typography } from "antd";
import { TimeAgo } from "@cocalc/frontend/components";
import { unfundedDeleteAt } from "@cocalc/util/compute-unfunded-deletion";

export const UNFUNDED_DELETION_RULE =
  "If your account can't pay for its storage, CoCalc sends you notices with the date and then deletes it.";

/** When a VM or home volume is deleted because its owner's account can't pay for
 * it. Only its owner is told why. */
export default function UnfundedDeletionDate({
  resource,
  accountId,
}: {
  resource: { owner_account_id: string; metadata?: Record<string, any> };
  accountId?: string;
}) {
  const date = unfundedDeleteAt(resource);
  if (!date) return null;
  return (
    <div>
      <Typography.Text type="danger">
        Deletes <TimeAgo date={date} />
        {resource.owner_account_id === accountId &&
          ": your account can't pay for it"}
      </Typography.Text>
    </div>
  );
}
