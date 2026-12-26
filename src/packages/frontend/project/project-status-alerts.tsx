/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Button, Space } from "antd";
import type { MouseEvent, ReactNode } from "react";

import {
  getAlertName,
  type Alert,
  type RuntimePackage,
} from "@cocalc/comm/project-status/types";

export type VisibleProjectStatusAlert = Exclude<Alert, { type: "cpu-cgroup" }>;

function alertToPlain(alert: any): Alert | undefined {
  const plain = typeof alert?.toJS === "function" ? alert.toJS() : alert;
  if (plain?.type == null) return;
  return plain as Alert;
}

function alertsToArray(projectStatus: any): any[] {
  const alerts = projectStatus?.get?.("alerts") ?? projectStatus?.alerts;
  if (alerts == null) return [];
  if (Array.isArray(alerts)) return alerts;
  if (typeof alerts.toJS === "function") {
    const plain = alerts.toJS();
    return Array.isArray(plain) ? plain : [];
  }
  if (typeof alerts.toArray === "function") return alerts.toArray();
  return [];
}

export function visibleProjectStatusAlerts(
  projectStatus: any,
): VisibleProjectStatusAlert[] {
  return alertsToArray(projectStatus).flatMap((value) => {
    const alert = alertToPlain(value);
    if (alert == null || alert.type === "cpu-cgroup") return [];
    return [alert as VisibleProjectStatusAlert];
  });
}

export function projectStatusAlertKey(
  alert: VisibleProjectStatusAlert,
): string {
  if (alert.type === "cpu-process") {
    return `${alert.type}:${alert.pids.join(",")}`;
  }
  if (alert.type === "component") {
    return `${alert.type}:${alert.names.join(",")}`;
  }
  if (alert.type === "runtime-packages") {
    return `${alert.type}:${alert.packages.join(",")}`;
  }
  return alert.type;
}

const WITHOUT_RUNTIME_PACKAGE: Record<RuntimePackage, string> = {
  sudo: "you can't install system software or run commands as root",
  "ca-certificates": "programs may fail to open https connections",
  libatomic: "some programs may not start",
};

function describeAlert(alert: VisibleProjectStatusAlert): ReactNode {
  switch (alert.type) {
    case "cpu-process":
      return (
        <>
          One or more project processes have been using high CPU for several
          minutes. This warning is based on project process samples, not overall
          host load.
          {alert.pids.length > 0 ? (
            <>
              {" "}
              PIDs: <code>{alert.pids.join(", ")}</code>.
            </>
          ) : null}
        </>
      );
    case "disk":
      return (
        <>
          Project storage has very little free space. Review disk usage before
          writes or downloads fail.
        </>
      );
    case "memory":
      return (
        <>
          The project is close to its memory limit. Open the process list to see
          current memory usage.
        </>
      );
    case "component":
      return (
        <>
          A project service is reporting a problem:{" "}
          <code>{alert.names.join(", ")}</code>.
        </>
      );
    case "runtime-packages":
      return (
        <>
          The image of this project lacks{" "}
          <code>{alert.packages.join(", ")}</code>, and installing{" "}
          {alert.packages.length > 1 ? "them" : "it"} at the start of the
          project failed. The project runs, but{" "}
          {alert.packages
            .map((name) => WITHOUT_RUNTIME_PACKAGE[name])
            .join("; ")}
          . If the project has no internet access, choose another image in the
          project settings. Otherwise, restart the project to try again.
        </>
      );
  }
}

export function ProjectStatusAlertDetails({
  alerts,
  onOpenInfo,
}: {
  alerts: VisibleProjectStatusAlert[];
  onOpenInfo?: (event: MouseEvent<HTMLElement>) => void;
}) {
  if (alerts.length === 0) return null;
  return (
    <Space vertical size={8} style={{ maxWidth: 360 }}>
      {alerts.map((alert) => (
        <div key={projectStatusAlertKey(alert)}>
          <b>{getAlertName(alert.type)} warning</b>
          <div style={{ marginTop: 4 }}>{describeAlert(alert)}</div>
        </div>
      ))}
      {onOpenInfo != null &&
      alerts.some(({ type }) => type !== "runtime-packages") ? (
        <Button size="small" onClick={onOpenInfo}>
          Open process list
        </Button>
      ) : null}
    </Space>
  );
}
