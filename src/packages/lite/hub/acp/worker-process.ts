/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readFileSync } from "node:fs";

/** When a process was started, in clock ticks since the boot. With its number,
 * this tells it from a later process that got the same number. */
export function processStartTimeTicks(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return;
    // (the fields after the command begin with the third; this is the 22nd)
    return stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/)[19];
  } catch {
    return;
  }
}

/** When this machine was booted, as milliseconds since the epoch. */
export function bootTimeMs(): number | undefined {
  try {
    const seconds = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    return seconds ? Number(seconds[1]) * 1000 : undefined;
  } catch {
    return;
  }
}

export function isPidAlive(pid?: number | null): boolean {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (err) {
    // (it is there, but belongs to another user)
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Whether the process that a worker recorded is there: "same" if it certainly
 * is, "gone" if it certainly isn't, and "unknown" if some process has its
 * number, but it isn't known whether that is the worker's. */
export function workerProcessState(
  {
    pid,
    pid_start_time_ticks,
    last_sign_at,
  }: {
    pid?: number | null;
    pid_start_time_ticks?: string | null;
    /** the last time at which the worker is known to have run */
    last_sign_at: number;
  },
  bootedAt: number | undefined = bootTimeMs(),
): "same" | "gone" | "unknown" {
  if (!isPidAlive(pid)) return "gone";
  // No process outlives a reboot, whatever has its number now.
  if (last_sign_at > 0 && bootedAt && last_sign_at < bootedAt) return "gone";
  const startTime = pid_start_time_ticks
    ? processStartTimeTicks(pid as number)
    : undefined;
  if (!startTime) return "unknown";
  return startTime === pid_start_time_ticks ? "same" : "gone";
}
