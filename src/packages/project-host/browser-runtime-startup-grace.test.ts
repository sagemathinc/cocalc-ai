/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// After a project-host restart (an upgrade), the browser presence published
// while the daemon was down is lost. The idle sweep must not stop projects
// before open browsers had a chance to be heard again.

import { startBrowserIdleStopMaintenance } from "./browser-runtime";
import { listProjectsByStates } from "./sqlite/projects";
import { getProjectStopState } from "./sqlite/stop-policy";

jest.mock("./sqlite/projects", () => ({ listProjectsByStates: jest.fn() }));
jest.mock("./sqlite/stop-policy", () => ({
  getProjectStopState: jest.fn(),
  noteProjectBrowserActivity: jest.fn(),
}));

const start = Date.parse("2026-12-03T12:00:00Z");
const minute = 60_000;

// A 30 min plan limit whose last presence was heard 31 min ago: due, unless
// the browser is heard again.
const due = {
  project_id: "p",
  state: "running",
  run_quota: { browser_idle_timeout: 1800 },
  state_updated_at: start - 120 * minute,
} as any;

describe("browser-idle sweep after a restart", () => {
  let clock = start;
  beforeEach(() => {
    clock = start;
    jest.useFakeTimers({ now: start });
    jest.clearAllMocks();
    jest.mocked(listProjectsByStates).mockReturnValue([due]);
  });
  afterEach(() => jest.useRealTimers());

  function startSweeper(stopProject: (id: string) => Promise<void>) {
    return startBrowserIdleStopMaintenance({
      stopProject,
      interval_ms: 30_000,
      startup_grace_ms: 3 * minute,
      now: () => clock,
    });
  }

  it("stops nothing during the startup grace", async () => {
    jest.mocked(getProjectStopState).mockReturnValue({
      project_id: "p",
      last_browser_activity_ms: start - 31 * minute,
    } as any);
    const stopProject = jest.fn(async (_id: string) => {});
    const stop = startSweeper(stopProject);
    for (let t = 0; t < 5; t++) {
      clock += 30_000;
      await jest.advanceTimersByTimeAsync(30_000);
    }
    expect(stopProject).not.toHaveBeenCalled();
    stop();
  });

  it("keeps a project whose browser is heard again during the grace", async () => {
    let lastPresence = start - 31 * minute;
    jest
      .mocked(getProjectStopState)
      .mockImplementation(
        () =>
          ({ project_id: "p", last_browser_activity_ms: lastPresence }) as any,
      );
    const stopProject = jest.fn(async (_id: string) => {});
    const stop = startSweeper(stopProject);
    clock += minute;
    await jest.advanceTimersByTimeAsync(minute);
    lastPresence = clock; // the browser published again
    for (let t = 0; t < 10; t++) {
      clock += 30_000;
      await jest.advanceTimersByTimeAsync(30_000);
    }
    expect(stopProject).not.toHaveBeenCalled();
    stop();
  });

  it("stops a project nobody returned to once the grace is over", async () => {
    jest.mocked(getProjectStopState).mockReturnValue({
      project_id: "p",
      last_browser_activity_ms: start - 31 * minute,
    } as any);
    const stopProject = jest.fn(async (_id: string) => {});
    const stop = startSweeper(stopProject);
    for (let t = 0; t < 7; t++) {
      clock += 30_000;
      await jest.advanceTimersByTimeAsync(30_000);
    }
    expect(stopProject).toHaveBeenCalledWith("p");
    stop();
  });
});
