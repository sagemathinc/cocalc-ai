/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Memory and CPU of a project-host process (the app, the agent worker, the
// Conat router and persist daemons), as a periodic log line, and for the app
// also live, so that growth (a leak, a GC that cannot keep up) can be followed
// over hours from /healthz or the host log, without access to the host.
//
// This is a diagnostic only. Nothing here may throw into its callers: a
// failed read must not fail startup or the app's health check (the daemon
// restarts the app after repeated failed health checks).

import getLogger from "@cocalc/backend/logger";
import { performance } from "node:perf_hooks";

const logger = getLogger("project-host:process-resources");

const MB = 1024 * 1024;
export const PROCESS_RESOURCE_LOG_INTERVAL_MS = 60_000;
export const PROCESS_RESOURCE_LOG_MARKER = "project-host process resources";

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
  // Average CPU over the interval that ended with this sample, measured on
  // a monotonic clock.
  interval_ms: number;
  cpu_percent: number;
};

// What /healthz returns: cheap to compute per request (RSS only), plus the
// latest periodic sample.
export type ProcessResourceStatus = {
  at: string;
  pid: number;
  uptime_s: number;
  rss_mb: number;
  last_interval?: ProcessResourceIntervalSample;
};

export type ProcessResourceReaders = {
  now: () => number;
  monotonicMs: () => number;
  memoryUsage: () => NodeJS.MemoryUsage;
  rss: () => number;
  cpuUsage: () => NodeJS.CpuUsage;
  uptime: () => number;
  pid: number;
};

const defaultReaders = (): ProcessResourceReaders => ({
  now: Date.now,
  monotonicMs: () => performance.now(),
  memoryUsage: () => process.memoryUsage(),
  rss: () => process.memoryUsage.rss(),
  cpuUsage: () => process.cpuUsage(),
  uptime: () => process.uptime(),
  pid: process.pid,
});

export const toMB = (bytes: number) => Math.round((bytes / MB) * 10) / 10;
const mb = toMB;

// Only numbers, so that no id, path or text can get into the log line.
export type ProcessResourceCounts = Record<string, number>;

export function unsentFields(connection: {
  getUnsentCounts: () => { packets: number; bytes: number };
}): ProcessResourceCounts {
  const { packets, bytes } = connection.getUnsentCounts();
  return { unsent_packets: packets, unsent_mb: mb(bytes) };
}

function safeCounts(
  counts?: () => ProcessResourceCounts,
): ProcessResourceCounts {
  try {
    return Object.fromEntries(
      Object.entries(counts?.() ?? {}).filter(([, x]) => Number.isFinite(x)),
    );
  } catch (err) {
    logger.debug("failed reading process counts", { err: `${err}` });
    return {};
  }
}
const percent = (cpuMicros: number, elapsedMs: number) =>
  elapsedMs > 0
    ? Math.max(0, Math.round((cpuMicros / 1000 / elapsedMs) * 1000) / 10)
    : 0;

type RawSample = {
  sample: ProcessResourceSample;
  cpu: NodeJS.CpuUsage;
  monotonicMs: number;
};

function sample(readers: ProcessResourceReaders): RawSample {
  const nowMs = readers.now();
  const monotonicMs = readers.monotonicMs();
  const memory = readers.memoryUsage();
  const cpu = readers.cpuUsage();
  const uptimeS = readers.uptime();
  return {
    monotonicMs,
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

function trySample(readers: ProcessResourceReaders): RawSample | undefined {
  try {
    return sample(readers);
  } catch (err) {
    logger.debug("failed sampling process resources", { err: `${err}` });
    return;
  }
}

let lastInterval: ProcessResourceIntervalSample | undefined;

// The live status, or undefined if it cannot be read right now.
export function getProcessResourceStatus(
  readers: ProcessResourceReaders = defaultReaders(),
): ProcessResourceStatus | undefined {
  try {
    return {
      at: new Date(readers.now()).toISOString(),
      pid: readers.pid,
      uptime_s: Math.round(readers.uptime()),
      rss_mb: mb(readers.rss()),
      ...(lastInterval ? { last_interval: { ...lastInterval } } : {}),
    };
  } catch (err) {
    logger.debug("failed reading process resources", { err: `${err}` });
    return;
  }
}

// The /healthz field: { process } when it can be read, otherwise nothing, so
// that the rest of the health response is unchanged.
export function processResourceHealthField(readers?: ProcessResourceReaders): {
  process?: ProcessResourceStatus;
} {
  const status = getProcessResourceStatus(readers);
  return status == null ? {} : { process: status };
}

// One line, so that a grep for the marker gets all the numbers.
export function formatProcessResourceLogLine(
  sample: ProcessResourceIntervalSample,
  name: string,
  counts: ProcessResourceCounts = {},
): string {
  const fields = {
    process: name,
    at: sample.at,
    pid: sample.pid,
    uptime_s: sample.uptime_s,
    interval_ms: sample.interval_ms,
    rss_mb: sample.rss_mb,
    heap_used_mb: sample.heap_used_mb,
    heap_total_mb: sample.heap_total_mb,
    external_mb: sample.external_mb,
    array_buffers_mb: sample.array_buffers_mb,
    cpu_percent: sample.cpu_percent,
    cpu_percent_since_start: sample.cpu_percent_since_start,
    cpu_user_ms: sample.cpu_user_ms,
    cpu_system_ms: sample.cpu_system_ms,
    ...counts,
  };
  return `${PROCESS_RESOURCE_LOG_MARKER} ${JSON.stringify(fields)}`;
}

// Logs one line with memory and CPU every interval, and keeps the latest for
// /healthz. Never throws; a failed read skips that interval. Returns a stop
// function.
export function startProcessResourceLogger({
  name,
  counts,
  intervalMs = PROCESS_RESOURCE_LOG_INTERVAL_MS,
  readers = defaultReaders(),
  log = (sample: ProcessResourceIntervalSample) =>
    logger.info(formatProcessResourceLogLine(sample, name, safeCounts(counts))),
}: {
  name: string;
  // More numbers for the log line; must be cheap.
  counts?: () => ProcessResourceCounts;
  intervalMs?: number;
  readers?: ProcessResourceReaders;
  log?: (sample: ProcessResourceIntervalSample) => void;
}): () => void {
  // The first good sample is the baseline for the first interval.
  let previous = trySample(readers);
  const tick = () => {
    const current = trySample(readers);
    if (current == null) return;
    if (previous == null) {
      previous = current;
      return;
    }
    const elapsedMs = Math.max(0, current.monotonicMs - previous.monotonicMs);
    const cpuMicros =
      current.cpu.user -
      previous.cpu.user +
      (current.cpu.system - previous.cpu.system);
    previous = current;
    lastInterval = {
      ...current.sample,
      interval_ms: Math.round(elapsedMs),
      cpu_percent: percent(cpuMicros, elapsedMs),
    };
    try {
      log(lastInterval);
    } catch (err) {
      logger.debug("failed logging process resources", { err: `${err}` });
    }
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  } catch (err) {
    logger.debug("failed starting the process resource logger", {
      err: `${err}`,
    });
  }
  return () => {
    if (timer != null) clearInterval(timer);
  };
}

export const __test__ = {
  reset: () => {
    lastInterval = undefined;
  },
};
