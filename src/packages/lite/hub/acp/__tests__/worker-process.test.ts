/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  bootTimeMs,
  processStartTimeTicks,
  workerProcessState,
} from "../worker-process";

const pid = process.pid;
const pid_start_time_ticks = processStartTimeTicks(pid);
const now = Date.now();

it("reads when a process was started and the machine was booted", () => {
  expect(pid_start_time_ticks).toMatch(/^\d+$/);
  expect(bootTimeMs()).toBeLessThan(now);
  // (there is no process with this number: Linux ends at 2^22)
  expect(processStartTimeTicks(2 ** 22 + 1)).toBeUndefined();
});

it("knows a worker's process by its number and start", () => {
  const worker = { pid, pid_start_time_ticks, last_sign_at: now };
  expect(workerProcessState(worker)).toBe("same");
  expect(workerProcessState({ ...worker, pid_start_time_ticks: "1" })).toBe(
    "gone",
  );
  expect(workerProcessState({ ...worker, pid: 2 ** 22 + 1 })).toBe("gone");
  expect(workerProcessState({ ...worker, pid: null })).toBe("gone");
  expect(workerProcessState({ ...worker, pid_start_time_ticks: null })).toBe(
    "unknown",
  );
});

it("takes a worker last seen before the boot for gone, if the boot is known", () => {
  const worker = { pid, pid_start_time_ticks, last_sign_at: now - 60_000 };
  expect(workerProcessState(worker, now - 30_000)).toBe("gone");
  expect(workerProcessState(worker, now - 90_000)).toBe("same");
  // (an explicit undefined would be read from the machine again)
  expect(workerProcessState(worker, 0)).toBe("same");
});

it("doesn't take another user's process for gone", () => {
  const kill = jest.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  });
  try {
    expect(workerProcessState({ pid, last_sign_at: now })).toBe("unknown");
  } finally {
    kill.mockRestore();
  }
});
