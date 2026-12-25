/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { fireEvent, render, screen, within } from "@testing-library/react";
import type { Host } from "@cocalc/conat/hub/api/hosts";
import type { HostLroState } from "../hooks/use-host-ops";
import {
  getHostOpFailure,
  getHostOpPhase,
  HostOpProgress,
} from "./host-op-progress";
import { HostStatusSummary } from "./host-status-summary";

jest.mock("@cocalc/frontend/users/user", () => ({ User: () => null }));

const HOST = {
  id: "host-1",
  name: "Host",
  owner: "account-1",
  region: "us-central1",
  size: "small",
  gpu: false,
  status: "running",
} as Host;

// As the worker stores an operation that failed.
function failedOp({
  kind = "host-deprovision",
  error = "Error: not authorized",
  progress_summary,
}: {
  kind?: string;
  error?: string | null;
  progress_summary?: any;
} = {}): HostLroState {
  return {
    op_id: "op-1",
    kind,
    summary: {
      op_id: "op-1",
      kind,
      scope_type: "host",
      scope_id: "host-1",
      status: "failed",
      error,
      progress_summary: progress_summary ?? {
        phase: "done",
        message: "operation failed",
        progress: 100,
        failed_during: {
          phase: "requesting",
          message: "requesting deprovision",
        },
      },
    } as any,
  };
}

describe("a failed host operation", () => {
  it("says on the host card that it failed, and why", () => {
    render(<HostStatusSummary host={HOST} op={failedOp()} />);
    expect(screen.getByText("Deprovision failed")).toBeTruthy();
    expect(screen.getByText("not authorized")).toBeTruthy();
    expect(screen.queryByText(/done/i)).toBeNull();
  });

  it("says the same in the status details, not that all is complete", async () => {
    render(<HostStatusSummary host={HOST} op={failedOp()} />);
    fireEvent.click(screen.getByRole("button", { name: /details/i }));
    const details = within(await screen.findByRole("tooltip"));
    expect(details.getByText("Deprovision failed")).toBeTruthy();
    expect(details.getByText("not authorized")).toBeTruthy();
    expect(details.queryByText("All actions are complete.")).toBeNull();
  });

  it("gives the reason in the host's drawer", () => {
    render(<HostOpProgress op={failedOp()} />);
    expect(screen.getByText("Deprovision failed")).toBeTruthy();
    expect(screen.getByText("not authorized")).toBeTruthy();
  });

  it("has the step in which it failed as its phase", () => {
    expect(getHostOpPhase(failedOp())).toBe("requesting");
    expect(
      getHostOpPhase(failedOp({ progress_summary: { phase: "done" } })),
    ).toBeUndefined();
  });

  it("shows the first line of a long error", () => {
    expect(
      getHostOpFailure(
        failedOp({ error: "Error: Error: no capacity\n    at start (x.js)" }),
      ),
    ).toEqual({ title: "Deprovision failed", reason: "no capacity" });
  });

  it("works without a stored error", () => {
    expect(getHostOpFailure(failedOp({ error: null }))).toEqual({
      title: "Deprovision failed",
      reason: undefined,
    });
  });

  it("doesn't call a restart failed whose readiness wasn't verified", () => {
    expect(
      getHostOpFailure(
        failedOp({
          kind: "host-restart",
          error: "Error: the request was sent",
          progress_summary: { phase: "readiness-unverified" },
        }),
      ),
    ).toEqual({
      title: "Restart: readiness not verified",
      reason: "the request was sent",
    });
  });
});

describe("the timeline of a failed host operation", () => {
  // The color of each step, by the step's name.
  async function stepColors(op: HostLroState): Promise<Record<string, string>> {
    render(<HostOpProgress op={op} />);
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const popup = await screen.findByRole("tooltip");
    const colors: Record<string, string> = {};
    for (const item of popup.querySelectorAll(".ant-timeline-item")) {
      const name = ["Queued", "Backups", "Request", "Wait", "Complete"].find(
        (label) => item.textContent?.includes(label),
      );
      const color = /ant-timeline-item-color-(\w+)/.exec(item.className)?.[1];
      colors[`${name}`] = `${color}`;
    }
    return colors;
  }

  it("marks the end, not the queue, if the failed step isn't stored", async () => {
    const op = failedOp({
      kind: "host-backup-all",
      error: "2 project backup(s) failed",
      progress_summary: { phase: "done", total: 5, succeeded: 3, failed: 2 },
    });
    expect(await stepColors(op)).toEqual({
      Queued: "green",
      Backups: "green",
      Complete: "red",
    });
  });

  it("marks the end if the failed step isn't one of the timeline", async () => {
    const op = failedOp({
      kind: "host-upgrade-software",
      progress_summary: {
        phase: "done",
        failed_during: { phase: "installing" },
      },
    });
    expect(await stepColors(op)).toEqual({
      Queued: "green",
      Request: "green",
      Wait: "green",
      Complete: "red",
    });
  });

  it("marks the step in which it failed if that is known", async () => {
    const op = failedOp({
      progress_summary: { phase: "done", failed_during: { phase: "backups" } },
    });
    expect(await stepColors(op)).toEqual({
      Queued: "green",
      Backups: "red",
      Request: "gray",
      Wait: "gray",
      Complete: "gray",
    });
  });

  it("marks the queue if no progress was stored", async () => {
    const op = failedOp();
    op.summary = { ...op.summary, progress_summary: null } as any;
    expect(await stepColors(op)).toEqual({
      Queued: "red",
      Backups: "gray",
      Request: "gray",
      Wait: "gray",
      Complete: "gray",
    });
  });

  it("is as before for a restart whose readiness wasn't verified", async () => {
    const op = failedOp({
      kind: "host-restart",
      progress_summary: { phase: "readiness-unverified" },
    });
    expect(await stepColors(op)).toEqual({
      Queued: "red",
      Request: "gray",
      Wait: "gray",
      Complete: "gray",
    });
  });
});

describe("a running host operation", () => {
  it("is shown with its phase as before", () => {
    const op = failedOp();
    op.summary = {
      ...op.summary,
      status: "running",
      error: null,
      progress_summary: { phase: "backups" },
    } as any;
    render(<HostStatusSummary host={HOST} op={op} />);
    expect(screen.getByText("Deprovision: backups")).toBeTruthy();
    expect(screen.queryByText(/failed/i)).toBeNull();
  });
});
