/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CloudHomeSaveStatus, {
  canSaveCloudHomeNow,
  formatSaveDuration,
} from "./compute-vm-cloud-home-status";

// the relative times are rendered against the real clock
const NOW = Date.now();
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

function vm(overrides: any = {}, status: any = {}) {
  return {
    state: "ready",
    desired_state: "running",
    home_volume_id: null,
    metadata: { temporary_home: true, cloud_home: true },
    cloud_home_status: {
      last_save_at: minutesAgo(6),
      last_save_ms: 14_000,
      last_save_bytes: 120_000_000,
      last_restore_at: minutesAgo(60),
      saving: false,
      error: null,
      ...status,
    },
    ...overrides,
  } as any;
}

const line = () =>
  screen.getByRole("group", { name: "Cloud /home save status" });
const noLine = () =>
  expect(
    screen.queryByRole("group", { name: "Cloud /home save status" }),
  ).toBeNull();

describe("the cloud /home save line", () => {
  it("running, recently saved: when, how long, how much", () => {
    render(<CloudHomeSaveStatus vm={vm()} now={NOW} />);
    expect(line()).toHaveTextContent(/^Saved .+ ago \(14 s, 120 MB new\)$/);
    expect(line()).not.toHaveTextContent(/overdue|failed/);
    expect(screen.getByText(/^Saved/)).not.toHaveStyle({
      color: "var(--cocalc-ui-warning)",
    });
  });

  it("the exact time of the save is in a tooltip", async () => {
    const user = userEvent.setup();
    render(<CloudHomeSaveStatus vm={vm()} now={NOW} />);
    await user.hover(screen.getByText(/^Saved/));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      `/home last saved ${new Date(minutesAgo(6)).toLocaleString()}`,
    );
  });

  it("running, last save over 30 minutes ago: a warning in words too", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm({}, { last_save_at: minutesAgo(45) })}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent(/^Saved .+ ago \(.+\) \(overdue\)$/);
    expect(screen.getByText(/^Saved/)).toHaveStyle({
      color: "var(--cocalc-ui-warning)",
    });
  });

  it("running, never saved since a long-ago restore: overdue", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm(
          {},
          { last_save_at: null, last_save_ms: null, last_save_bytes: null },
        )}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent(
      /^Not saved yet; restored .+ ago \(overdue\)$/,
    );
  });

  it("the last save failed: the error, as a warning", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm({}, { error: "R2 credentials expired" })}
        now={NOW}
      />,
    );
    const error = screen.getByText(/Last \/home save failed/);
    expect(error).toHaveTextContent(
      "Last /home save failed: R2 credentials expired",
    );
    expect(error).toHaveStyle({ color: "var(--cocalc-ui-warning)" });
    // the last successful save is still shown
    expect(line()).toHaveTextContent(/Saved .+ ago/);
  });

  it("saving: says so, and is not overdue meanwhile", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm({}, { saving: true, last_save_at: minutesAgo(45) })}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent("Saving /home…");
    expect(line()).not.toHaveTextContent(/overdue/);
  });

  it("stopped: only when /home was saved", () => {
    const { unmount } = render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "stopped", desired_state: "stopped" },
          { last_save_at: minutesAgo(120) },
        )}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent(/^\/home saved .+ ago$/);
    unmount();
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "stopped", desired_state: "stopped" },
          { last_save_at: null },
        )}
        now={NOW}
      />,
    );
    noLine();
  });

  it("in any other state: the last save, and a failed save", () => {
    const { unmount } = render(
      <CloudHomeSaveStatus
        vm={vm({ state: "starting" }, { last_save_at: minutesAgo(120) })}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent(/^\/home saved .+ ago$/);
    unmount();
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "failed", desired_state: "running" },
          { last_save_at: null, error: "exit 3" },
        )}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent("Last /home save failed: exit 3");
  });

  it("stopping, or ready with a stop requested: saving before stop", () => {
    for (const v of [
      vm({ state: "stopping", desired_state: "stopped" }),
      vm({ state: "ready", desired_state: "stopped" }),
    ]) {
      const { unmount } = render(<CloudHomeSaveStatus vm={v} now={NOW} />);
      expect(line()).toHaveTextContent("Saving /home before stop…");
      expect(line()).not.toHaveTextContent(/overdue/);
      unmount();
    }
    // a failed save before stop shows both
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "stopping", desired_state: "stopped" },
          { error: "exit 5" },
        )}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent("Last /home save failed: exit 5");
    expect(line()).toHaveTextContent("Saving /home before stop…");
  });

  it("announces a finished or failed save, never the relative times", () => {
    const { rerender } = render(<CloudHomeSaveStatus vm={vm()} now={NOW} />);
    const live = screen.getByRole("status");
    // nothing is announced for what was already there
    expect(live).toBeEmptyDOMElement();
    expect(line()).not.toHaveAttribute("aria-live");
    expect(live).not.toContainElement(screen.getByText(/^Saved/));
    rerender(
      <CloudHomeSaveStatus
        vm={vm({}, { last_save_at: minutesAgo(0) })}
        now={NOW}
      />,
    );
    expect(live).toHaveTextContent("/home saved to cloud storage");
    rerender(
      <CloudHomeSaveStatus
        vm={vm({}, { last_save_at: minutesAgo(0), error: "R2 unreachable" })}
        now={NOW}
      />,
    );
    expect(live).toHaveTextContent("/home save failed: R2 unreachable");
  });

  it("nothing for a VM without cloud /home, or without a summary", () => {
    for (const v of [
      vm({ metadata: {} }),
      vm({ home_volume_id: "vol" }),
      vm({ cloud_home_status: null }),
    ]) {
      const { container, unmount } = render(
        <CloudHomeSaveStatus vm={v} now={NOW} />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it("Save now applies only to a running cloud /home VM", () => {
    expect(canSaveCloudHomeNow(vm())).toBe(true);
    expect(canSaveCloudHomeNow(vm({ metadata: {} }))).toBe(false);
    expect(
      canSaveCloudHomeNow(vm({ state: "stopped", desired_state: "stopped" })),
    ).toBe(false);
    expect(canSaveCloudHomeNow(vm({ desired_state: "stopped" }))).toBe(false);
    expect(canSaveCloudHomeNow(vm({ state: "starting" }))).toBe(false);
  });

  it("formats durations compactly", () => {
    expect(formatSaveDuration(400)).toBe("under 1 s");
    expect(formatSaveDuration(14_200)).toBe("14 s");
    expect(formatSaveDuration(125_000)).toBe("2 min 5 s");
    expect(formatSaveDuration(3_900_000)).toBe("1 h 5 min");
  });
});
