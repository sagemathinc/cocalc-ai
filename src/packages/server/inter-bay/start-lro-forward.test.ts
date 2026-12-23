/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export {};

let configuredBayId = "bay-0";
let getLroClientMock: jest.Mock;
let getLroStreamMock: jest.Mock;
let publishProgressMock: jest.Mock;

jest.mock("@cocalc/server/lro/route", () => ({
  __esModule: true,
  getLroClient: (...args: any[]) => getLroClientMock(...args),
}));

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

jest.mock("@cocalc/conat/lro/client", () => ({
  __esModule: true,
  get: (...args: any[]) => getLroStreamMock(...args),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  __esModule: true,
  getConfiguredBayId: jest.fn(() => configuredBayId),
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  __esModule: true,
  getInterBayBridge: jest.fn(() => ({
    projectLro: jest.fn(() => ({
      publishProgress: (...args: any[]) => publishProgressMock(...args),
    })),
  })),
}));

jest.mock("@cocalc/server/projects/active-operation", () => ({
  __esModule: true,
  updateProjectActiveOperationProgress: jest.fn(async () => undefined),
}));

const ROUTED_CLIENT = { id: "routed-client" };

describe("forwardRemoteStartLroProgress", () => {
  beforeEach(() => {
    jest.resetModules();
    configuredBayId = "bay-0";
    getLroClientMock = jest.fn(async () => ROUTED_CLIENT);
    getLroStreamMock = jest.fn();
    publishProgressMock = jest.fn(async () => undefined);
  });

  it("does nothing for same-bay starts", async () => {
    const { forwardRemoteStartLroProgress } =
      await import("./start-lro-forward");

    const close = await forwardRemoteStartLroProgress({
      project_id: "00000000-0000-4000-8000-000000000001",
      op_id: "00000000-0000-4000-8000-000000000002",
      source_bay_id: "bay-0",
    });

    expect(getLroStreamMock).not.toHaveBeenCalled();
    await expect(close()).resolves.toBeUndefined();
  });

  it("does not block cross-bay starts while opening the progress stream", async () => {
    configuredBayId = "bay-1";
    getLroStreamMock.mockImplementation(() => new Promise(() => undefined));
    const { forwardRemoteStartLroProgress } =
      await import("./start-lro-forward");

    const close = await Promise.race([
      forwardRemoteStartLroProgress({
        project_id: "00000000-0000-4000-8000-000000000001",
        op_id: "00000000-0000-4000-8000-000000000002",
        source_bay_id: "bay-0",
      }),
      new Promise<"timeout">((resolve) => setTimeout(resolve, 25, "timeout")),
    ]);

    expect(close).not.toBe("timeout");
    expect(getLroStreamMock).toHaveBeenCalledTimes(1);
    // on the connection to the project's host, where the messages are sent
    expect(getLroClientMock).toHaveBeenCalledWith({
      scope_type: "project",
      scope_id: "00000000-0000-4000-8000-000000000001",
    });
    expect(getLroStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({ client: ROUTED_CLIENT }),
    );
    if (close !== "timeout") {
      await expect(close()).resolves.toBeUndefined();
    }
  });

  it("does not open the stream when the start ends during the route lookup", async () => {
    configuredBayId = "bay-1";
    let found!: (client: any) => void;
    getLroClientMock = jest.fn(
      () => new Promise((resolve) => (found = resolve)),
    );
    const { forwardRemoteStartLroProgress } =
      await import("./start-lro-forward");
    const close = await forwardRemoteStartLroProgress({
      project_id: "00000000-0000-4000-8000-000000000001",
      op_id: "00000000-0000-4000-8000-000000000002",
      source_bay_id: "bay-0",
    });
    await close();
    found(ROUTED_CLIENT);
    await new Promise((resolve) => setImmediate(resolve));
    expect(getLroClientMock).toHaveBeenCalledTimes(1);
    expect(getLroStreamMock).not.toHaveBeenCalled();
  });

  it("ends the start even if forwarding its progress hangs", async () => {
    configuredBayId = "bay-1";
    publishProgressMock = jest.fn(() => new Promise(() => {}));
    const event = (ts: number) => ({ type: "progress", ts, phase: `p${ts}` });
    getLroStreamMock = jest.fn(async () => ({
      getAll: () => [event(1), event(2)],
      on: jest.fn(),
      removeListener: jest.fn(),
      close: jest.fn(),
    }));
    const { forwardRemoteStartLroProgress } =
      await import("./start-lro-forward");
    const close = await forwardRemoteStartLroProgress({
      project_id: "00000000-0000-4000-8000-000000000001",
      op_id: "00000000-0000-4000-8000-000000000002",
      source_bay_id: "bay-0",
    });
    await new Promise((resolve) => setImmediate(resolve));
    const started = Date.now();
    await close();
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(publishProgressMock).toHaveBeenCalledTimes(1);
    // an unreachable project host must not be retried forever
    expect(getLroStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({ bootstrapRetry: false }),
    );
  });
});
