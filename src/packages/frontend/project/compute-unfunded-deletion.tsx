/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Typography } from "antd";
import { TimeAgo } from "@cocalc/frontend/components";

export const UNFUNDED_DELETION_RULE =
  "If your account can't pay for its storage, CoCalc sends you notices with the date and then deletes it.";

type Resource = {
  owner_account_id: string;
  deletes_at?: string | null;
  expires_at?: string | Date | null;
};

/** When it is deleted before its deadline, or without one: its owner's account can't
 * pay for it. */
export function unfundedDate(resource?: Resource): Date | undefined {
  if (!resource?.deletes_at) return;
  const { deletes_at, expires_at } = resource;
  const date = new Date(deletes_at);
  return expires_at && new Date(expires_at) <= date ? undefined : date;
}

/** That date. Only its owner is told why. */
export default function UnfundedDeletionDate({
  resource,
  accountId,
}: {
  resource: Resource;
  accountId?: string;
}) {
  const date = unfundedDate(resource);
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
