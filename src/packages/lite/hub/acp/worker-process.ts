/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readFileSync } from "node:fs";

function processStat(
  pid: number,
): { state: string; startTimeTicks?: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return;
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/);
    // (the fields after the command begin with the third; the start is the 22nd)
    return { state: fields[0], startTimeTicks: fields[19] };
  } catch {
    return;
  }
}

/** When a process was started, in clock ticks since the boot. With its number,
 * this tells it from a later process that got the same number. */
export function processStartTimeTicks(pid: number): string | undefined {
  return processStat(pid)?.startTimeTicks;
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

// How long a sign of life from before the boot has to stay the last one. The
// boot's time is the clock's minus the uptime, so it moves with the clock: once
// that is set forward, the last sign of a worker that runs can seem to be from
// before the boot, until it gives the next one.
export const BEFORE_BOOT_CONFIRM_MS = 60_000;
const beforeBootSince = new Map<string, number>();

/** Whether this has been the worker's last sign of life for so long already,
 * by a clock that nobody sets. */
function staysBeforeBoot(worker: string, now: number): boolean {
  const since = beforeBootSince.get(worker);
  if (since != null) return now - since >= BEFORE_BOOT_CONFIRM_MS;
  if (beforeBootSince.size >= 1000) beforeBootSince.clear();
  beforeBootSince.set(worker, now);
  return false;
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
  now: number = performance.now(),
): "same" | "gone" | "unknown" {
  if (!isPidAlive(pid)) return "gone";
  const stat = processStat(pid as number);
  // It has ended, but its parent hasn't collected it yet.
  if (stat && /^[ZXx]$/.test(stat.state)) return "gone";
  const startTime = pid_start_time_ticks ? stat?.startTimeTicks : undefined;
  if (startTime && startTime !== pid_start_time_ticks) return "gone";
  // No process outlives a reboot, whatever has its number and start now.
  if (
    last_sign_at > 0 &&
    bootedAt &&
    last_sign_at < bootedAt &&
    staysBeforeBoot(`${pid}:${pid_start_time_ticks}:${last_sign_at}`, now)
  ) {
    return "gone";
  }
  return startTime ? "same" : "unknown";
}
