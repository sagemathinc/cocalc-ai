export {};

import { EventEmitter } from "events";

let getLroClientMock: jest.Mock;
let getLroStreamMock: jest.Mock;
let updateLroMock: jest.Mock;
let publishLroSummaryMock: jest.Mock;

class FakeStream extends EventEmitter {
  private events: any[] = [];
  closeCalls = 0;

  getAll() {
    return [...this.events];
  }

  push(event: any) {
    this.events.push(event);
    this.emit("change", event);
  }

  close() {
    this.closeCalls += 1;
    this.emit("closed");
  }
}

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
  getLogger: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

jest.mock("@cocalc/server/lro/route", () => ({
  __esModule: true,
  getLroClient: (...args: any[]) => getLroClientMock(...args),
}));

jest.mock("@cocalc/conat/lro/client", () => ({
  __esModule: true,
  get: (...args: any[]) => getLroStreamMock(...args),
}));

jest.mock("@cocalc/server/lro/lro-db", () => ({
  __esModule: true,
  updateLro: (...args: any[]) => updateLroMock(...args),
}));

jest.mock("@cocalc/server/lro/stream", () => ({
  __esModule: true,
  publishLroSummary: (...args: any[]) => publishLroSummaryMock(...args),
}));

describe("mirrorStartLroProgress", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.useRealTimers();
    delete process.env.COCALC_START_LRO_PROGRESS_STREAM_TIMEOUT_MS;
    getLroClientMock = jest.fn(async () => ({}));
    getLroStreamMock = jest.fn();
    updateLroMock = jest.fn(async ({ op_id, progress_summary }) => ({
      op_id,
      scope_type: "project",
      scope_id: "proj-1",
      status: "running",
      progress_summary,
    }));
    publishLroSummaryMock = jest.fn(async () => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("persists streamed project-start progress into the lro summary", async () => {
    const stream = new FakeStream();
    getLroStreamMock.mockResolvedValue(stream);
    const { mirrorStartLroProgress } = await import("./start-lro-progress");

    const close = await mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    });

    expect(getLroStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({ bootstrapRetry: false }),
    );

    stream.push({
      type: "progress",
      ts: 1000,
      phase: "cache_rootfs",
      message: "pulling RootFS image",
      progress: 61,
      detail: { transferred: "512 MiB" },
    });

    await close();

    expect(updateLroMock).toHaveBeenCalledWith({
      op_id: "op-1",
      progress_summary: {
        phase: "cache_rootfs",
        message: "pulling RootFS image",
        progress: 61,
        detail: { transferred: "512 MiB" },
      },
    });
    expect(publishLroSummaryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: "project",
        scope_id: "proj-1",
        summary: expect.objectContaining({
          op_id: "op-1",
          progress_summary: expect.objectContaining({
            phase: "cache_rootfs",
            progress: 61,
          }),
        }),
      }),
    );
    expect(stream.closeCalls).toBe(1);
  });

  it("closes the mirror as soon as the operation becomes terminal", async () => {
    const stream = new FakeStream();
    getLroStreamMock.mockResolvedValue(stream);
    const { mirrorStartLroProgress } = await import("./start-lro-progress");

    await mirrorStartLroProgress({ project_id: "proj-1", op_id: "op-1" });
    stream.push({
      type: "summary",
      ts: 2000,
      summary: {
        op_id: "op-1",
        scope_type: "project",
        scope_id: "proj-1",
        status: "succeeded",
      },
    });

    expect(stream.closeCalls).toBe(1);
  });

  it("does not block project start when the lro progress stream hangs", async () => {
    process.env.COCALC_START_LRO_PROGRESS_STREAM_TIMEOUT_MS = "1";
    getLroStreamMock.mockReturnValue(new Promise(() => undefined));
    const { mirrorStartLroProgress } = await import("./start-lro-progress");

    const close = await mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    });
    await close();

    expect(updateLroMock).not.toHaveBeenCalled();
    expect(publishLroSummaryMock).not.toHaveBeenCalled();
  });

  it("closes a stream that finishes opening after the mirror timeout", async () => {
    jest.useFakeTimers();
    process.env.COCALC_START_LRO_PROGRESS_STREAM_TIMEOUT_MS = "1";
    const stream = new FakeStream();
    let resolveOpening: ((stream: FakeStream) => void) | undefined;
    getLroStreamMock.mockReturnValue(
      new Promise<FakeStream>((resolve) => {
        resolveOpening = resolve;
      }),
    );
    const { mirrorStartLroProgress } = await import("./start-lro-progress");

    const mirror = mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    });
    await jest.advanceTimersByTimeAsync(1);
    await mirror;
    resolveOpening?.(stream);
    await jest.advanceTimersByTimeAsync(0);

    expect(stream.closeCalls).toBe(1);
  });

  it("opens the stream over the client chosen for the whole operation", async () => {
    const client = { name: "project host client" };
    getLroClientMock.mockResolvedValue(client);
    getLroStreamMock.mockResolvedValue(new FakeStream());
    const { mirrorStartLroProgress } = await import("./start-lro-progress");

    const close = await mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    });
    await close();

    expect(getLroClientMock).toHaveBeenCalledWith({
      scope_type: "project",
      scope_id: "proj-1",
    });
    expect(getLroStreamMock).toHaveBeenCalledTimes(1);
    expect(getLroStreamMock.mock.calls[0][0].client).toBe(client);
    expect(getLroStreamMock.mock.calls[0][0].bootstrapRetry).toBe(false);
  });

  it("counts the route lookup in the opening timeout and opens nothing late", async () => {
    jest.useFakeTimers();
    process.env.COCALC_START_LRO_PROGRESS_STREAM_TIMEOUT_MS = "2000";
    let resolveClient!: (client: any) => void;
    getLroClientMock.mockReturnValue(
      new Promise((resolve) => {
        resolveClient = resolve;
      }),
    );
    const { mirrorStartLroProgress } = await import("./start-lro-progress");

    let started = false;
    const mirror = mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    }).then((close) => {
      started = true;
      return close;
    });
    await jest.advanceTimersByTimeAsync(1999);
    expect(started).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(started).toBe(true);
    await (
      await mirror
    )();

    resolveClient({});
    await jest.advanceTimersByTimeAsync(10);
    expect(getLroStreamMock).not.toHaveBeenCalled();
  });

  it("closing waits for a pending summary and survives its failure", async () => {
    const stream = new FakeStream();
    getLroStreamMock.mockResolvedValue(stream);
    let failPublish!: (err: Error) => void;
    publishLroSummaryMock = jest.fn(
      () =>
        new Promise((_, reject) => {
          failPublish = reject;
        }),
    );
    const { mirrorStartLroProgress } = await import("./start-lro-progress");
    const close = await mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    });
    stream.push({ type: "progress", ts: 1, phase: "start", message: "start" });

    let closed = false;
    const closing = close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
    expect(stream.closeCalls).toBe(1);
    expect(closed).toBe(false);

    failPublish(new Error("timeout"));
    await closing;
    expect(closed).toBe(true);
    expect(publishLroSummaryMock).toHaveBeenCalledTimes(1);
  });

  it("stays closed, and can be closed, after its client goes away", async () => {
    const stream = new FakeStream();
    getLroStreamMock.mockResolvedValue(stream);
    const { mirrorStartLroProgress } = await import("./start-lro-progress");
    const close = await mirrorStartLroProgress({
      project_id: "proj-1",
      op_id: "op-1",
    });

    // as when the client of the project's host is closed for good
    stream.emit("closed");
    stream.push({ type: "progress", ts: 1, phase: "start", message: "start" });
    await new Promise((resolve) => setImmediate(resolve));
    await close();

    expect(getLroClientMock).toHaveBeenCalledTimes(1);
    expect(getLroStreamMock).toHaveBeenCalledTimes(1);
    expect(updateLroMock).not.toHaveBeenCalled();
    expect(publishLroSummaryMock).not.toHaveBeenCalled();
  });
});
