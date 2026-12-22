/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  __test__,
  getProcessResourceStatus,
  PROCESS_RESOURCE_LOG_INTERVAL_MS,
  startProcessResourceLogger,
} from "./process-resources";

const MB = 1024 * 1024;

function fakeReaders() {
  const state = {
    now: 1_000_000,
    uptime: 100,
    rss: 800 * MB,
    heapUsed: 300 * MB,
    cpu: { user: 30_000_000, system: 20_000_000 },
  };
  return {
    state,
    readers: {
      now: () => state.now,
      memoryUsage: () =>
        ({
          rss: state.rss,
          heapUsed: state.heapUsed,
          heapTotal: 400 * MB,
          external: 50 * MB,
          arrayBuffers: 10 * MB,
        }) as NodeJS.MemoryUsage,
      cpuUsage: () => ({ ...state.cpu }),
      uptime: () => state.uptime,
      pid: 4242,
    },
  };
}

describe("project-host process resources", () => {
  beforeEach(() => {
    __test__.reset();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("reports live memory and CPU since start", () => {
    const { readers } = fakeReaders();
    expect(getProcessResourceStatus(readers)).toEqual({
      at: new Date(1_000_000).toISOString(),
      pid: 4242,
      uptime_s: 100,
      rss_mb: 800,
      heap_used_mb: 300,
      heap_total_mb: 400,
      external_mb: 50,
      array_buffers_mb: 10,
      cpu_user_ms: 30_000,
      cpu_system_ms: 20_000,
      // 50 s of CPU in 100 s.
      cpu_percent_since_start: 50,
    });
  });

  it("logs memory and CPU over each interval and keeps the latest for /healthz", () => {
    jest.useFakeTimers();
    const { state, readers } = fakeReaders();
    const log = jest.fn();
    const stop = startProcessResourceLogger({ readers, log });

    // Ten minutes later: RSS grew, and the process used 9 of 10 minutes of
    // one core.
    state.now += PROCESS_RESOURCE_LOG_INTERVAL_MS;
    state.uptime += PROCESS_RESOURCE_LOG_INTERVAL_MS / 1000;
    state.rss = 2_000 * MB;
    state.cpu = {
      user: 30_000_000 + 500_000_000,
      system: 20_000_000 + 40_000_000,
    };
    jest.advanceTimersByTime(PROCESS_RESOURCE_LOG_INTERVAL_MS);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatchObject({
      rss_mb: 2_000,
      interval_ms: PROCESS_RESOURCE_LOG_INTERVAL_MS,
      cpu_percent: 90,
    });
    expect(getProcessResourceStatus(readers).last_interval).toMatchObject({
      rss_mb: 2_000,
      cpu_percent: 90,
    });

    stop();
    jest.advanceTimersByTime(3 * PROCESS_RESOURCE_LOG_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("keeps logging after a failed sample", () => {
    jest.useFakeTimers();
    const { state, readers } = fakeReaders();
    const log = jest.fn();
    let fail = false;
    const stop = startProcessResourceLogger({
      readers: {
        ...readers,
        memoryUsage: () => {
          if (fail) throw new Error("EMFILE");
          return readers.memoryUsage();
        },
      },
      log,
    });
    fail = true;
    state.now += PROCESS_RESOURCE_LOG_INTERVAL_MS;
    jest.advanceTimersByTime(PROCESS_RESOURCE_LOG_INTERVAL_MS);
    expect(log).not.toHaveBeenCalled();
    fail = false;
    state.now += PROCESS_RESOURCE_LOG_INTERVAL_MS;
    jest.advanceTimersByTime(PROCESS_RESOURCE_LOG_INTERVAL_MS);
    expect(log).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not keep the process alive", () => {
    const unref = jest.fn();
    const spy = jest
      .spyOn(global, "setInterval")
      .mockReturnValue({ unref } as any);
    const clear = jest
      .spyOn(global, "clearInterval")
      .mockImplementation(() => {});
    const stop = startProcessResourceLogger({ log: jest.fn() });
    expect(unref).toHaveBeenCalled();
    stop();
    spy.mockRestore();
    clear.mockRestore();
  });
});
