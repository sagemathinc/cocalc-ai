/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Alert } from "antd";

export const STOPPED_EARLY_MESSAGE =
  "The search was stopped early, so there may be more results.";

// Shown when the filesystem ended a search at its time or size limit.  What is
// listed (or an empty list) is then not the complete answer.
export function StoppedEarlyAlert() {
  return (
    <Alert
      role="status"
      style={{ marginTop: "10px" }}
      type="warning"
      title={STOPPED_EARLY_MESSAGE}
    />
  );
}
