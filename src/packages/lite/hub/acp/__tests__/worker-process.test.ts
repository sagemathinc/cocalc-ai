/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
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

it("takes a worker last seen before the boot for gone, if that stays so", () => {
  const worker = { pid, pid_start_time_ticks, last_sign_at: now - 60_000 };
  const booted = now - 30_000;
  expect(workerProcessState(worker, booted, 0)).toBe("same");
  expect(workerProcessState(worker, booted, 59_000)).toBe("same");
  expect(workerProcessState(worker, booted, 60_000)).toBe("gone");
  // (another process has its number: no need to wait)
  const other = { ...worker, pid_start_time_ticks: "1" };
  expect(workerProcessState(other, booted, 0)).toBe("gone");
  expect(workerProcessState(worker, now - 90_000, 60_000)).toBe("same");
  // (an explicit undefined would be read from the machine again)
  expect(workerProcessState(worker, 0, 60_000)).toBe("same");
});

it("doesn't take a running worker for gone after the clock was set forward", () => {
  // the boot seems to be later than its last sign of life, until the next one
  const booted = now - 10_000;
  const worker = { pid, pid_start_time_ticks, last_sign_at: now - 20_000 };
  expect(workerProcessState(worker, booted, 100_000)).toBe("same");
  worker.last_sign_at = now;
  expect(workerProcessState(worker, booted, 200_000)).toBe("same");
  // set forward once more
  expect(workerProcessState(worker, now + 5000, 201_000)).toBe("same");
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

it("takes a process that has ended for gone, before its parent collects it", async () => {
  // (sleep never collects the child that it got from the shell)
  const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 60"]);
  try {
    const [line] = await once(parent.stdout, "data");
    const ended = Number(`${line}`);
    const state = () =>
      readFileSync(`/proc/${ended}/stat`, "utf8").split(") ")[1][0];
    const until = Date.now() + 4000;
    while (state() !== "Z" && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(state()).toBe("Z");
    const pid_start_time_ticks = processStartTimeTicks(ended);
    expect(pid_start_time_ticks).toMatch(/^\d+$/);
    const last_sign_at = Date.now();
    for (const start of [pid_start_time_ticks, null]) {
      expect(
        workerProcessState({
          pid: ended,
          pid_start_time_ticks: start,
          last_sign_at,
        }),
      ).toBe("gone");
    }
  } finally {
    parent.kill("SIGKILL");
  }
});
