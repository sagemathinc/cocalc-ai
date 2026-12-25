/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { createServer, request as httpRequest } from "node:http";
import type { RequestListener, Server } from "node:http";
import type { AddressInfo } from "node:net";

const mockWarn = jest.fn();
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: mockWarn,
    error: jest.fn(),
  }),
}));

import { forwardProviderRequest } from "./credential-http-relay";

const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

async function relayTo(upstreamPort: number): Promise<number> {
  return await listen((request, response) => {
    void forwardProviderRequest({
      request,
      response,
      policy: {
        upstream: new URL(`http://127.0.0.1:${upstreamPort}`),
        allowedPathPrefix: "/v1/",
        allowedMethods: new Set(["POST"]),
        credentialHeader: "authorization",
        credentialValue: () => "Bearer secret-token",
      },
      requests: new Set(),
      isClosed: () => false,
    });
  });
}

function post(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { port, host: "127.0.0.1", method: "POST", path: "/v1/messages?x=y" },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end("private body");
  });
}

beforeEach(() => mockWarn.mockClear());
afterEach(() => {
  jest.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

it("logs nothing for an ordinary answer", async () => {
  const upstream = await listen((request, response) => {
    request.resume();
    response.end("{}");
  });
  expect(await post(await relayTo(upstream))).toBe(200);
  expect(mockWarn).not.toHaveBeenCalled();
});

it.each([429, 500, 529])("logs one line for status %s", async (status) => {
  const upstream = await listen((request, response) => {
    request.resume();
    response.writeHead(status);
    response.end("private answer");
  });
  expect(await post(await relayTo(upstream))).toBe(status);
  expect(mockWarn).toHaveBeenCalledTimes(1);
  expect(mockWarn).toHaveBeenCalledWith("provider request was slow or failed", {
    outcome: "error-status",
    status,
    answered_after_ms: expect.any(Number),
    elapsed_ms: expect.any(Number),
  });
  expect(JSON.stringify(mockWarn.mock.calls)).not.toMatch(
    /secret|private|messages/,
  );
});

it("logs a request that gets no answer", async () => {
  const upstream = await listen((request) => {
    request.resume();
    request.on("end", () => request.socket.destroy());
  });
  expect(await post(await relayTo(upstream))).toBe(502);
  expect(mockWarn).toHaveBeenCalledTimes(1);
  expect(mockWarn.mock.calls[0][1]).toMatchObject({
    outcome: "no-answer",
    answered_after_ms: undefined,
  });
});

it("logs an answer that took long to begin", async () => {
  let offset = 0;
  const now = Date.now;
  jest.spyOn(Date, "now").mockImplementation(() => now() + offset);
  const upstream = await listen((request, response) => {
    request.resume();
    offset = 45_000;
    response.end("{}");
  });
  expect(await post(await relayTo(upstream))).toBe(200);
  expect(mockWarn).toHaveBeenCalledTimes(1);
  expect(mockWarn.mock.calls[0][1]).toMatchObject({
    outcome: "slow",
    status: 200,
  });
});

it.each(["destroy", "resetAndDestroy"] as const)(
  "ends the caller's response when the answer is cut off (%s)",
  async (cut) => {
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-length": "100" });
      response.write("half");
      setTimeout(() => request.socket[cut](), 50);
    });
    const outcome = await Promise.race([
      post(await relayTo(upstream)).then(
        (status) => `ended ${status}`,
        () => "broken",
      ),
      new Promise((resolve) => setTimeout(() => resolve("still open"), 2000)),
    ]);
    expect({ outcome, logs: mockWarn.mock.calls.map(([, x]) => x) }).toEqual({
      outcome: "broken",
      logs: [
        {
          outcome: "broken-off",
          status: 200,
          answered_after_ms: expect.any(Number),
          elapsed_ms: expect.any(Number),
        },
      ],
    });
  },
);

it("names the cut, not the slowness, of a slow answer that is cut off", async () => {
  let offset = 0;
  const now = Date.now;
  jest.spyOn(Date, "now").mockImplementation(() => now() + offset);
  const upstream = await listen((request, response) => {
    request.resume();
    offset = 45_000;
    response.writeHead(200, { "content-length": "100" });
    response.write("half");
    setTimeout(() => request.socket.destroy(), 50);
  });
  await expect(post(await relayTo(upstream))).rejects.toThrow();
  expect(mockWarn).toHaveBeenCalledTimes(1);
  const line = mockWarn.mock.calls[0][1];
  expect(line).toMatchObject({ outcome: "broken-off", status: 200 });
  expect(line.answered_after_ms).toBeGreaterThanOrEqual(45_000);
});
