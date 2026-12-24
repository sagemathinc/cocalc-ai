/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import fs from "node:fs";
import path from "node:path";

const mockLogger = {
  info: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
};
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => mockLogger,
}));

import {
  __test__,
  formatProcessResourceLogLine,
  getProcessResourceStatus,
  PROCESS_RESOURCE_LOG_INTERVAL_MS,
  PROCESS_RESOURCE_LOG_MARKER,
  processResourceHealthField,
  startProcessResourceLogger,
  unsentFields,
} from "./process-resources";

const MB = 1024 * 1024;
const INTERVAL = PROCESS_RESOURCE_LOG_INTERVAL_MS;

function fakeReaders() {
  const state = {
    now: 1_000_000,
    monotonic: 50_000,
    uptime: 100,
    rss: 800 * MB,
    heapUsed: 300 * MB,
    cpu: { user: 30_000_000, system: 20_000_000 },
    fail: false,
  };
  const check = () => {
    if (state.fail) throw new Error("EMFILE: too many open files");
  };
  return {
    state,
    readers: {
      now: () => state.now,
      monotonicMs: () => state.monotonic,
      memoryUsage: () => {
        check();
        return {
          rss: state.rss,
          heapUsed: state.heapUsed,
          heapTotal: 400 * MB,
          external: 50 * MB,
          arrayBuffers: 10 * MB,
        } as NodeJS.MemoryUsage;
      },
      rss: () => {
        check();
        return state.rss;
      },
      cpuUsage: () => ({ ...state.cpu }),
      uptime: () => state.uptime,
      pid: 4242,
    },
  };
}

// Advance both clocks and add CPU time, then fire the interval timer.
function elapse(
  state: ReturnType<typeof fakeReaders>["state"],
  ms: number,
  cpuMs: number,
) {
  state.now += ms;
  state.monotonic += ms;
  state.uptime += ms / 1000;
  state.cpu = { user: state.cpu.user + cpuMs * 1000, system: state.cpu.system };
  jest.advanceTimersByTime(ms);
}

describe("project-host process resources", () => {
  beforeEach(() => {
    __test__.reset();
    jest.useFakeTimers();
    mockLogger.info.mockClear();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("reports cheap live numbers for /healthz", () => {
    const { readers } = fakeReaders();
    expect(getProcessResourceStatus(readers)).toEqual({
      at: new Date(1_000_000).toISOString(),
      pid: 4242,
      uptime_s: 100,
      rss_mb: 800,
    });
  });

  it("logs each interval with its own CPU and keeps the latest for /healthz", () => {
    const { state, readers } = fakeReaders();
    const log = jest.fn();
    const stop = startProcessResourceLogger({ name: "app", readers, log });

    // 9 of 10 minutes of one core, then RSS grows and 3 of 10 minutes.
    elapse(state, INTERVAL, 0.9 * INTERVAL);
    state.rss = 2_000 * MB;
    elapse(state, INTERVAL, 0.3 * INTERVAL);

    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toMatchObject({
      rss_mb: 800,
      interval_ms: INTERVAL,
      cpu_percent: 90,
    });
    expect(log.mock.calls[1][0]).toMatchObject({
      rss_mb: 2_000,
      interval_ms: INTERVAL,
      cpu_percent: 30,
    });
    expect(getProcessResourceStatus(readers)?.last_interval).toMatchObject({
      rss_mb: 2_000,
      cpu_percent: 30,
    });

    stop();
    elapse(state, 3 * INTERVAL, 0);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("measures intervals on the monotonic clock, not the wall clock", () => {
    const { state, readers } = fakeReaders();
    const log = jest.fn();
    const stop = startProcessResourceLogger({ name: "app", readers, log });
    // The wall clock steps back an hour during the interval.
    state.now -= 60 * 60_000;
    elapse(state, INTERVAL, 0.5 * INTERVAL);
    expect(log.mock.calls[0][0]).toMatchObject({
      interval_ms: INTERVAL,
      cpu_percent: 50,
    });
    stop();
  });

  it("survives a failed first sample: startup goes on and the next good one is the baseline", () => {
    const { state, readers } = fakeReaders();
    const log = jest.fn();
    state.fail = true;
    let stop: () => void = () => {};
    expect(() => {
      stop = startProcessResourceLogger({ name: "app", readers, log });
    }).not.toThrow();
    // Still failing: nothing logged.
    elapse(state, INTERVAL, 0.5 * INTERVAL);
    expect(log).not.toHaveBeenCalled();
    // Recovered: this sample becomes the baseline.
    state.fail = false;
    elapse(state, INTERVAL, 0.5 * INTERVAL);
    expect(log).not.toHaveBeenCalled();
    // The first full interval after recovery.
    elapse(state, INTERVAL, 0.2 * INTERVAL);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatchObject({
      interval_ms: INTERVAL,
      cpu_percent: 20,
    });
    stop();
  });

  it("keeps logging after a failed sample", () => {
    const { state, readers } = fakeReaders();
    const log = jest.fn();
    const stop = startProcessResourceLogger({ name: "app", readers, log });
    state.fail = true;
    elapse(state, INTERVAL, 0);
    expect(log).not.toHaveBeenCalled();
    state.fail = false;
    elapse(state, INTERVAL, 0.1 * INTERVAL);
    expect(log).toHaveBeenCalledTimes(1);
    // The failed interval is folded into the next one.
    expect(log.mock.calls[0][0]).toMatchObject({
      interval_ms: 2 * INTERVAL,
      cpu_percent: 5,
    });
    stop();
  });

  it("omits the /healthz field, and does not throw, when the live read fails", () => {
    const { state, readers } = fakeReaders();
    state.fail = true;
    expect(() => processResourceHealthField(readers)).not.toThrow();
    expect(processResourceHealthField(readers)).toEqual({});
    state.fail = false;
    expect(processResourceHealthField(readers)).toEqual({
      process: expect.objectContaining({ rss_mb: 800 }),
    });
  });

  it("writes the default log line as one grep-able line of JSON", () => {
    const { state, readers } = fakeReaders();
    const stop = startProcessResourceLogger({ name: "app", readers });
    elapse(state, INTERVAL, 0.25 * INTERVAL);
    expect(mockLogger.info).toHaveBeenCalledTimes(1);
    const args = mockLogger.info.mock.calls[0];
    expect(args).toHaveLength(1);
    const line: string = args[0];
    expect(typeof line).toBe("string");
    expect(line).not.toContain("\n");
    expect(line.startsWith(`${PROCESS_RESOURCE_LOG_MARKER} {`)).toBe(true);
    const fields = JSON.parse(line.slice(PROCESS_RESOURCE_LOG_MARKER.length));
    expect(fields).toMatchObject({
      process: "app",
      rss_mb: 800,
      cpu_percent: 25,
    });
    stop();
  });

  it("adds the counts of the process, only numbers, and logs without them if they fail", () => {
    const { state, readers } = fakeReaders();
    let fail = false;
    const connection = {
      getUnsentCounts: () => {
        if (fail) throw Error("closed");
        return { packets: 7, bytes: 9.5 * MB };
      },
    };
    const stop = startProcessResourceLogger({
      name: "acp-worker",
      readers,
      counts: () => ({
        ...unsentFields(connection),
        turns: 3,
        path: "/secret" as any,
      }),
    });
    const lastLine = () =>
      JSON.parse(
        mockLogger.info.mock.calls
          .at(-1)[0]
          .slice(PROCESS_RESOURCE_LOG_MARKER.length),
      );
    elapse(state, INTERVAL, 0);
    expect(lastLine()).toMatchObject({
      process: "acp-worker",
      rss_mb: 800,
      unsent_packets: 7,
      unsent_mb: 9.5,
      turns: 3,
    });
    expect(lastLine()).not.toHaveProperty("path");
    fail = true;
    elapse(state, INTERVAL, 0);
    expect(mockLogger.info).toHaveBeenCalledTimes(2);
    expect(lastLine()).toMatchObject({ process: "acp-worker", rss_mb: 800 });
    expect(lastLine()).not.toHaveProperty("turns");
    stop();
  });

  it("formats only the explicit sample fields", () => {
    const line = formatProcessResourceLogLine(
      {
        at: "t",
        pid: 1,
        uptime_s: 2,
        rss_mb: 3,
        heap_used_mb: 4,
        heap_total_mb: 5,
        external_mb: 6,
        array_buffers_mb: 7,
        cpu_user_ms: 8,
        cpu_system_ms: 9,
        cpu_percent_since_start: 10,
        interval_ms: 11,
        cpu_percent: 12,
        extra: "not logged",
      } as any,
      "app",
    );
    expect(line).not.toContain("not logged");
  });

  it("does not keep the process alive", () => {
    const unref = jest.fn();
    const spy = jest
      .spyOn(global, "setInterval")
      .mockReturnValue({ unref } as any);
    const clear = jest
      .spyOn(global, "clearInterval")
      .mockImplementation(() => {});
    const stop = startProcessResourceLogger({ name: "app", log: jest.fn() });
    expect(unref).toHaveBeenCalled();
    stop();
    expect(clear).toHaveBeenCalled();
    spy.mockRestore();
    clear.mockRestore();
  });
});

// main.ts and master.ts are too large to start in a unit test; these checks
// fail if the wiring of the new field is removed.
describe("process resource wiring", () => {
  const read = (file: string) =>
    fs.readFileSync(path.join(__dirname, file), "utf8");

  it("the app's /healthz adds the guarded field, and the logger starts and stops", () => {
    const main = read("main.ts");
    const healthz = main.slice(main.indexOf('app.get("/healthz"'));
    expect(healthz.slice(0, 600)).toContain("...processResourceHealthField()");
    expect(main).toContain('name: "app"');
    expect(main).toContain("stopProcessResourceLogger?.()");
  });

  it.each([
    ["acp-worker.ts", "acp-worker"],
    ["conat-persist-daemon.ts", "conat-persist"],
    ["conat-router-daemon.ts", "conat-router"],
  ])("%s logs under its own name and stops", (file, name) => {
    const source = read(file);
    const start = source.indexOf("startProcessResourceLogger({");
    expect(source.slice(start, start + 100)).toContain(`name: "${name}"`);
    expect(source.slice(start)).toContain("stopProcessResourceLogger();");
  });

  it("probePublicRouteOrigin passes the field through", () => {
    const master = read("master.ts");
    const probe = master.slice(master.indexOf("async probePublicRouteOrigin"));
    expect(probe.slice(0, 1500)).toContain("process: body.process");
  });
});
