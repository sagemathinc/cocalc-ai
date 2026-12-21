/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Button } from "antd";
import { useState } from "react";
import { Icon } from "@cocalc/frontend/components";

// Refetches the students' payment status now.
export function PaymentRefreshButton({
  refresh,
}: {
  refresh: () => Promise<unknown>;
}) {
  const [refreshing, setRefreshing] = useState(false);
  return (
    <Button
      size="small"
      type="text"
      aria-label="Refresh payment status"
      title="Refresh payment status"
      loading={refreshing}
      icon={<Icon name="refresh" />}
      onClick={async () => {
        setRefreshing(true);
        try {
          await refresh();
        } finally {
          setRefreshing(false);
        }
      }}
    />
  );
}
