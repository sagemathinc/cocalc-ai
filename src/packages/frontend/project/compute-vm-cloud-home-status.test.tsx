/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CloudHomeSaveStatus, {
  canSaveCloudHomeNow,
  formatSaveDuration,
  SAVE_OVERDUE_TEXT,
  saveRequestOutcome,
  saveRequestText,
  STOP_WAITING_TEXT,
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

  it("saving held for a repair: the owner's text as an alert, instead of the stored error", () => {
    const { unmount } = render(
      <CloudHomeSaveStatus
        vm={vm(
          {},
          {
            error: "the volume's HEAD needs repair (sb-cloud repair-head)",
            save_held: {
              case: "running",
              last_save_at: minutesAgo(6),
              alerted: true,
              volume_id: "vol-1",
            },
          },
        )}
        now={NOW}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      /^Saving is paused because the saved copy of \/home needs a repair\. Last confirmed save: .+\. Changes made since then are on this VM and are not saved yet\. After the repair, request a new save and wait for it to succeed before deleting this VM or discarding unsaved changes\. CoCalc has been alerted\. Reference: volume vol-1\.$/,
    );
    expect(screen.queryByText(/sb-cloud repair-head/)).toBeNull();
    unmount();
    // a start that failed in this hold: not "start it to retry"
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "off", desired_state: "stopped" },
          {
            restore_failed: true,
            restore_failures: 1,
            save_held: {
              case: "start",
              last_save_at: null,
              alerted: false,
              volume_id: "vol-1",
            },
          },
        )}
        now={NOW}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This VM's /home can't be loaded because its saved copy needs a repair. Last confirmed save: no confirmed save yet. Please contact support and mention the reference below. Reference: volume vol-1.",
    );
    expect(screen.queryByText(/Start it to retry/)).toBeNull();
  });

  it("while held and overdue: only the hold's alert, never 'try Save /home now'", () => {
    const held = {
      case: "running",
      last_save_at: minutesAgo(120),
      alerted: true,
      volume_id: "vol-1",
    };
    render(
      <CloudHomeSaveStatus
        vm={vm(
          {},
          {
            last_save_at: minutesAgo(120),
            save_overdue: true,
            error: "the volume's HEAD needs repair",
            save_held: held,
          },
        )}
        now={NOW}
      />,
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(/Saving is paused/);
    expect(screen.queryByText(/Try "Save \/home now"/)).toBeNull();
  });

  it("announces the hold, not the stored error or 'start it to retry'", () => {
    const held = {
      case: "start",
      last_save_at: null,
      alerted: true,
      volume_id: "vol-1",
    };
    const { rerender } = render(
      <CloudHomeSaveStatus
        vm={vm({ state: "off", desired_state: "stopped" })}
        now={NOW}
      />,
    );
    rerender(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "off", desired_state: "stopped" },
          {
            restore_failed: true,
            restore_failures: 1,
            error: "Restoring /home failed: HEAD needs repair",
            save_held: held,
          },
        )}
        now={NOW}
      />,
    );
    const status = screen.queryByRole("status");
    expect(status?.textContent ?? "").not.toMatch(/retry|HEAD needs repair/);
    expect(screen.getByRole("alert")).toHaveTextContent(/can't be loaded/);
  });

  it("a finished request whose outcome isn't recorded says so", () => {
    // (a hub without per-request outcomes: an older request than the latest)
    const status = {
      save_done_seq: 9,
      save_done_ok: true,
      last_save_bytes: 10,
    } as any;
    expect(saveRequestOutcome(status, 9)).toBe("saved");
    expect(saveRequestOutcome(status, 7)).toBe("unknown");
    expect(saveRequestText("unknown", status)).toMatch(
      /outcome isn't recorded/,
    );
  });

  it("a request keeps the outcome of the save that first covered it", () => {
    const status = {
      save_done_seq: 8,
      save_done_ok: true,
      last_save_bytes: 0,
      save_outcomes: [
        { from: 1, to: 7, ok: false },
        { from: 8, to: 8, ok: true },
      ],
    } as any;
    expect(saveRequestOutcome(status, 7)).toBe("failed");
    expect(saveRequestOutcome(status, 8)).toBe("unchanged");
  });

  it("a stop waiting for the owner: why, in words, for each reason", () => {
    const texts = {
      budget:
        "Saving /home before stopping has failed for 30 minutes. The VM keeps running (and billed); the save is retried every 10 minutes.",
      stale:
        "/home was saved from somewhere else meanwhile, so this VM's copy wasn't saved over it. The VM keeps running (and billed).",
      repair:
        "/home needs an operator's repair before it can be saved. The VM keeps running (and billed).",
      unsaved:
        "/home on this server can't be saved safely. The VM keeps running (and billed).",
    };
    expect(STOP_WAITING_TEXT).toEqual(texts);
    for (const [reason, text] of Object.entries(texts)) {
      const { unmount } = render(
        <CloudHomeSaveStatus
          vm={vm(
            { state: "ready", desired_state: "stopped" },
            { stop_waiting_for_owner: reason },
          )}
          now={NOW}
        />,
      );
      expect(line()).toHaveTextContent(text);
      expect(screen.getByText(text)).toHaveStyle({
        color: "var(--cocalc-ui-warning)",
      });
      // it is no longer just "saving"
      expect(line()).not.toHaveTextContent("Saving /home before stop…");
      // no discard without the owner's handler
      expect(
        screen.queryByRole("button", {
          name: "Stop and discard unsaved changes",
        }),
      ).toBeNull();
      unmount();
    }
  });

  it("the owner may stop and discard, after a confirmation", async () => {
    const user = userEvent.setup();
    const onDiscard = jest.fn(async () => {});
    const saved = minutesAgo(40);
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "ready", desired_state: "stopped" },
          { stop_waiting_for_owner: "stale", last_save_at: saved },
        )}
        now={NOW}
        onDiscardUnsaved={onDiscard}
      />,
    );
    const button = screen.getByRole("button", {
      name: "Stop and discard unsaved changes",
    });
    await user.click(button);
    const dialog = await screen.findByRole("dialog", {
      name: "Stop and discard unsaved changes?",
    });
    expect(dialog).toHaveTextContent(
      `Changes to /home since ${new Date(saved).toLocaleString()} will be lost, including those of everyone else using this VM (other project or group members with access). This can't be undone.`,
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onDiscard).not.toHaveBeenCalled();
    await user.click(button);
    await user.click(
      within(
        await screen.findByRole("dialog", {
          name: "Stop and discard unsaved changes?",
        }),
      ).getByRole("button", { name: "Discard and stop" }),
    );
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("(control) no discard while the stop isn't waiting for the owner", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm({ state: "ready", desired_state: "stopped" })}
        now={NOW}
        onDiscardUnsaved={jest.fn()}
      />,
    );
    expect(
      screen.queryByRole("button", {
        name: "Stop and discard unsaved changes",
      }),
    ).toBeNull();
  });

  it("a failed restore: the VM was stopped, and a start retries", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "stopped", desired_state: "stopped" },
          {
            restore_failed: true,
            restore_failures: 2,
            error: "HEAD unreadable",
          },
        )}
        now={NOW}
      />,
    );
    expect(line()).toHaveTextContent(
      "Restoring /home failed (2×), so the VM was stopped. Start it to retry.",
    );
    expect(line()).toHaveTextContent(
      "Last /home restore failed: HEAD unreadable",
    );
    expect(line()).not.toHaveTextContent(/save failed/);
  });

  it("announces a stop waiting for the owner, and a failed restore", () => {
    const { rerender } = render(
      <CloudHomeSaveStatus
        vm={vm({ state: "ready", desired_state: "stopped" })}
        now={NOW}
      />,
    );
    const live = screen.getByRole("status");
    expect(live).toBeEmptyDOMElement();
    rerender(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "ready", desired_state: "stopped" },
          { stop_waiting_for_owner: "repair" },
        )}
        now={NOW}
      />,
    );
    expect(live).toHaveTextContent(STOP_WAITING_TEXT.repair);
    rerender(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "stopped", desired_state: "stopped" },
          { restore_failed: true, restore_failures: 1 },
        )}
        now={NOW}
      />,
    );
    expect(live).toHaveTextContent(
      "Restoring /home failed (1×), so the VM was stopped. Start it to retry.",
    );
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
    // not while saving is held for a repair (such a save is refused)
    expect(
      canSaveCloudHomeNow(
        vm(
          {},
          {
            save_held: {
              case: "running",
              last_save_at: null,
              alerted: true,
              volume_id: "vol-1",
            },
          },
        ),
      ),
    ).toBe(false);
  });

  it("formats durations compactly", () => {
    expect(formatSaveDuration(400)).toBe("under 1 s");
    expect(formatSaveDuration(14_200)).toBe("14 s");
    expect(formatSaveDuration(125_000)).toBe("2 min 5 s");
    expect(formatSaveDuration(3_900_000)).toBe("1 h 5 min");
  });

  it("Save /home now: the outcome of this browser's request", () => {
    const pending = { save_request_seq: 3, save_done_seq: 2 };
    const { rerender } = render(
      <CloudHomeSaveStatus vm={vm({}, pending)} now={NOW} saveRequestSeq={3} />,
    );
    const live = screen.getByRole("status");
    expect(line()).toHaveTextContent("Save /home now: requested, waiting");
    rerender(
      <CloudHomeSaveStatus
        vm={vm({}, { ...pending, saving: true })}
        now={NOW}
        saveRequestSeq={3}
      />,
    );
    expect(line()).toHaveTextContent("Save /home now: saving…");
    // (the generic "Saving /home…" line isn't repeated)
    expect(line()).not.toHaveTextContent(/^Saving \/home…|Saving \/home…$/);
    rerender(
      <CloudHomeSaveStatus
        vm={vm(
          {},
          {
            save_request_seq: 3,
            save_done_seq: 3,
            save_done_ok: true,
            last_save_bytes: 0,
          },
        )}
        now={NOW}
        saveRequestSeq={3}
      />,
    );
    expect(line()).toHaveTextContent(
      "Save /home now: done, nothing changed since the last save",
    );
    expect(live).toHaveTextContent("nothing changed since the last save");
    rerender(
      <CloudHomeSaveStatus
        vm={vm(
          {},
          {
            save_request_seq: 4,
            save_done_seq: 4,
            save_done_ok: false,
            error: "sb-cloud: can't read the credential file",
          },
        )}
        now={NOW}
        saveRequestSeq={4}
      />,
    );
    expect(line()).toHaveTextContent(
      "Save /home now failed (the error is above)",
    );
    expect(within(line()).getByText(/^Save \/home now failed/)).toHaveStyle({
      color: "var(--cocalc-ui-warning)",
    });
    expect(live).toHaveTextContent(
      "Save /home now failed: sb-cloud: can't read the credential file",
    );
  });

  it("classifies a save request", () => {
    const status = vm().cloud_home_status;
    expect(saveRequestOutcome(status, undefined)).toBeUndefined();
    expect(
      saveRequestOutcome(
        { ...status, save_done_seq: 5, save_done_ok: true },
        5,
      ),
    ).toBe("saved");
    // a later save covering the request counts, by its recorded range
    expect(
      saveRequestOutcome(
        {
          ...status,
          save_done_seq: 7,
          save_done_ok: true,
          save_outcomes: [{ from: 1, to: 7, ok: true }],
        },
        5,
      ),
    ).toBe("saved");
    // without a range covering it, its outcome is unknown
    expect(
      saveRequestOutcome(
        { ...status, save_done_seq: 7, save_done_ok: true },
        5,
      ),
    ).toBe("unknown");
    expect(
      saveRequestOutcome({ ...status, save_done_seq: 4, saving: true }, 5),
    ).toBe("saving");
  });

  it("the hub reports saves overdue: a loud warning, even while saving", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm({}, { save_overdue: true, saving: true })}
        now={NOW}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(SAVE_OVERDUE_TEXT);
    expect(SAVE_OVERDUE_TEXT).toMatch(/over 30 minutes/);
    expect(line()).toHaveTextContent(/\(overdue\)/);
  });

  it("(control) no overdue warning for a stopped VM", () => {
    render(
      <CloudHomeSaveStatus
        vm={vm(
          { state: "stopped", desired_state: "stopped" },
          { save_overdue: true },
        )}
        now={NOW}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
