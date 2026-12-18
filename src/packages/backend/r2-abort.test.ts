/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A listing whose page stalls is cancelled by its AbortSignal: while
// waiting for the response, in the middle of the body, and between
// retries; a cancelled request is never retried.

import { EventEmitter } from "node:events";

const requests: Array<{ req: any; res?: any }> = [];
let mode: "no-response" | "stalled-body" | "retry" = "no-response";

jest.mock("node:https", () => ({
  __esModule: true,
  default: {
    request: (_opts: any, onResponse: (res: any) => void) => {
      const req: any = new EventEmitter();
      req.destroyed = false;
      req.destroy = jest.fn((err?: Error) => {
        req.destroyed = true;
        if (err) req.emit("error", err);
      });
      req.end = () => {
        if (mode === "retry") {
          // a retryable connection error
          setImmediate(() =>
            req.emit(
              "error",
              Object.assign(new Error("reset"), { code: "ECONNRESET" }),
            ),
          );
          return;
        }
        if (mode === "stalled-body") {
          // headers and part of the body, then nothing
          const res: any = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          entry.res = res;
          setImmediate(() => {
            onResponse(res);
            res.emit("data", Buffer.from("<ListBucketResult>"));
          });
        }
      };
      const entry: { req: any; res?: any } = { req };
      requests.push(entry);
      return req;
    },
  },
}));

import { scanR2Objects } from "./r2";

const auth = {
  endpoint: "https://acct.r2.cloudflarestorage.com",
  accessKey: "AKID",
  secretKey: "SECRET",
  bucket: "bucket",
  region: "auto",
};

beforeEach(() => {
  requests.length = 0;
});

it.each(["no-response", "stalled-body"] as const)(
  "a stalled page (%s) is cancelled promptly and not retried",
  async (m) => {
    mode = m;
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error("deadline")), 50);
    await expect(
      scanR2Objects({
        auth,
        prefix: "vols/x/",
        onPage: () => undefined,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(requests).toHaveLength(1);
    expect(requests[0].req.destroy).toHaveBeenCalled();
  },
);

it("an abort during the wait between retries ends the listing", async () => {
  mode = "retry";
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 50);
  await expect(
    scanR2Objects({
      auth,
      prefix: "vols/x/",
      onPage: () => undefined,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ code: "ABORT_ERR" });
  // without the abort, the retries wait for seconds
  expect(Date.now() - started).toBeLessThan(2_000);
});

it("an already aborted signal sends nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    scanR2Objects({
      auth,
      onPage: () => undefined,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ code: "ABORT_ERR" });
  expect(requests).toHaveLength(0);
});
