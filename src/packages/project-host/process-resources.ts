/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Memory and CPU of the project-host process, live and as a periodic log
// line, so that growth (a leak, a GC that cannot keep up) can be followed
// over hours from /healthz or the host log, without access to the host.

import getLogger from "@cocalc/backend/logger";

const logger = getLogger("project-host:process-resources");

const MB = 1024 * 1024;
export const PROCESS_RESOURCE_LOG_INTERVAL_MS = 10 * 60_000;

export type ProcessResourceSample = {
  at: string;
  pid: number;
  uptime_s: number;
  rss_mb: number;
  heap_used_mb: number;
  heap_total_mb: number;
  external_mb: number;
  array_buffers_mb: number;
  // CPU time the process has used since it started.
  cpu_user_ms: number;
  cpu_system_ms: number;
  // Average CPU since the process started (100 = one full core).
  cpu_percent_since_start: number;
};

export type ProcessResourceIntervalSample = ProcessResourceSample & {
  // Average CPU over the interval that ended with this sample.
  interval_ms: number;
  cpu_percent: number;
};

export type ProcessResourceStatus = ProcessResourceSample & {
  // The latest periodic sample, with CPU over its interval.
  last_interval?: ProcessResourceIntervalSample;
};

type Readers = {
  now: () => number;
  memoryUsage: () => NodeJS.MemoryUsage;
  cpuUsage: () => NodeJS.CpuUsage;
  uptime: () => number;
  pid: number;
};

const defaultReaders = (): Readers => ({
  now: Date.now,
  memoryUsage: () => process.memoryUsage(),
  cpuUsage: () => process.cpuUsage(),
  uptime: () => process.uptime(),
  pid: process.pid,
});

const mb = (bytes: number) => Math.round((bytes / MB) * 10) / 10;
const percent = (cpuMicros: number, elapsedMs: number) =>
  elapsedMs > 0 ? Math.round((cpuMicros / 1000 / elapsedMs) * 1000) / 10 : 0;

function sample(readers: Readers): {
  sample: ProcessResourceSample;
  cpu: NodeJS.CpuUsage;
  nowMs: number;
} {
  const nowMs = readers.now();
  const memory = readers.memoryUsage();
  const cpu = readers.cpuUsage();
  const uptimeS = readers.uptime();
  return {
    nowMs,
    cpu,
    sample: {
      at: new Date(nowMs).toISOString(),
      pid: readers.pid,
      uptime_s: Math.round(uptimeS),
      rss_mb: mb(memory.rss),
      heap_used_mb: mb(memory.heapUsed),
      heap_total_mb: mb(memory.heapTotal),
      external_mb: mb(memory.external),
      array_buffers_mb: mb(memory.arrayBuffers ?? 0),
      cpu_user_ms: Math.round(cpu.user / 1000),
      cpu_system_ms: Math.round(cpu.system / 1000),
      cpu_percent_since_start: percent(cpu.user + cpu.system, uptimeS * 1000),
    },
  };
}

let lastInterval: ProcessResourceIntervalSample | undefined;

export function getProcessResourceStatus(
  readers: Readers = defaultReaders(),
): ProcessResourceStatus {
  return {
    ...sample(readers).sample,
    ...(lastInterval ? { last_interval: { ...lastInterval } } : {}),
  };
}

// Logs one line with memory and CPU every interval, and keeps the latest for
// /healthz. Returns a stop function.
export function startProcessResourceLogger({
  intervalMs = PROCESS_RESOURCE_LOG_INTERVAL_MS,
  readers = defaultReaders(),
  log = (sample: ProcessResourceIntervalSample) =>
    logger.info("project-host process resources", sample),
}: {
  intervalMs?: number;
  readers?: Readers;
  log?: (sample: ProcessResourceIntervalSample) => void;
} = {}): () => void {
  let previous = sample(readers);
  const tick = () => {
    try {
      const current = sample(readers);
      const elapsedMs = current.nowMs - previous.nowMs;
      const cpuMicros =
        current.cpu.user -
        previous.cpu.user +
        (current.cpu.system - previous.cpu.system);
      previous = current;
      lastInterval = {
        ...current.sample,
        interval_ms: elapsedMs,
        cpu_percent: percent(cpuMicros, elapsedMs),
      };
      log(lastInterval);
    } catch (err) {
      logger.debug("failed sampling process resources", { err: `${err}` });
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
  };
}

export const __test__ = {
  reset: () => {
    lastInterval = undefined;
  },
};
