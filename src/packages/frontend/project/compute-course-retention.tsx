/*
 * This file is part of CoCalc: Copyright 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { Alert, Typography } from "antd";

/** The course can't pay for this disk anymore. Seen by the student and by an
 * instructor who can see the resource. */
export default function CourseRetention({
  until,
  compact = false,
}: {
  until?: string;
  compact?: boolean;
}) {
  const time = Date.parse(until ?? "");
  if (!Number.isFinite(time)) return null;
  const title = `CoCalc keeps this disk until ${new Date(time).toLocaleString()}, then deletes it.`;
  if (compact) return <Typography.Text type="warning">{title}</Typography.Text>;
  return (
    <Alert
      showIcon
      type="warning"
      style={{ margin: "8px 0" }}
      title={title}
      description="The course can no longer pay for it. Nobody is charged for this time, and there is no automatic backup. To keep the data, its owner can move it to personal funding, or copy the data out while it has funding. The instructor can add credit, if the course allowance is still open."
    />
  );
}
