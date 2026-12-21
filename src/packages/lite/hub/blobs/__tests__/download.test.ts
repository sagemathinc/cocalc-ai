/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ debug: jest.fn(), error: jest.fn() }),
}));
jest.mock("../upload", () => ({ BLOB_STORE_NAME: "blobs" }));

import init from "../download";

const uuid = "4a91b24f-3aaf-4afa-a907-640cafc8f1d6";
const crossOrigin = {
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
};

function setup(get: (uuid: string) => Promise<unknown>) {
  let handler: any;
  init(
    {
      get: (_path: string, fn: any) => {
        handler = fn;
      },
    },
    { sync: { akv: () => ({ get }) } },
  );
  const headers: Record<string, string> = {};
  const res: any = {
    set: jest.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    }),
    type: jest.fn(),
    attachment: jest.fn(),
    send: jest.fn(),
    sendStatus: jest.fn(),
    status: jest.fn(() => res),
  };
  return { handler, res, headers };
}

describe("lite /blobs cross-origin headers", () => {
  it("are on the blob itself", async () => {
    const { handler, res, headers } = setup(async () => Buffer.from("png"));
    await handler({ query: { uuid }, path: "/blobs/a.png", headers: {} }, res);
    expect(res.send).toHaveBeenCalledWith(Buffer.from("png"));
    expect(headers).toMatchObject(crossOrigin);
  });

  it("are on a 304", async () => {
    const { handler, res, headers } = setup(async () => Buffer.from("png"));
    await handler(
      {
        query: { uuid },
        path: "/blobs/a.png",
        headers: { "if-none-match": uuid },
      },
      res,
    );
    expect(res.sendStatus).toHaveBeenCalledWith(304);
    expect(headers).toMatchObject(crossOrigin);
  });

  it("are on errors (invalid id, missing blob, store failure)", async () => {
    for (const [get, request, status] of [
      [async () => null, { query: { uuid: "nope" } }, 404],
      [async () => null, { query: { uuid } }, 404],
      [
        async () => {
          throw new Error("boom");
        },
        { query: { uuid } },
        500,
      ],
    ] as const) {
      const { handler, res, headers } = setup(get as any);
      await handler({ ...request, path: "/blobs/a.png", headers: {} }, res);
      expect(res.status).toHaveBeenCalledWith(status);
      expect(headers).toMatchObject(crossOrigin);
    }
  });
});
