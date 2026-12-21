/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A measurement is billed, so its listing must be complete and well formed
// for both prefixes: a 200 page cut short or garbled, an invalid size, a
// bad second page or a bad second prefix fails the measurement (which keeps
// the last one and is retried later) instead of reading as fewer or smaller
// objects. Through the real sizer and R2 listing, with HTTPS answered here.

import { EventEmitter } from "node:events";

/** the pages to answer, in order (any further request: a test failure) */
let pages: string[] = [];
const requested: string[] = [];

jest.mock("node:https", () => ({
  __esModule: true,
  default: {
    request: (opts: any, onResponse: (res: any) => void) => {
      const req: any = new EventEmitter();
      req.destroyed = false;
      req.destroy = jest.fn();
      req.write = () => true;
      req.end = () => {
        requested.push(`${opts.path}`);
        const body = pages.shift();
        const res: any = new EventEmitter();
        res.statusCode = body == null ? 500 : 200;
        res.headers = {};
        setImmediate(() => {
          onResponse(res);
          res.emit("data", Buffer.from(body ?? "<Error/>"));
          res.emit("end");
        });
      };
      return req;
    },
  },
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({}),
}));
jest.mock("./config", () => ({
  getCloudHomeConfig: async () => ({
    r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
    bucketPrefix: "site",
  }),
}));
jest.mock("./credentials", () => ({
  cloudVolumePrefixes: (id: string) => [`vols/${id}/`, `lock/vols/${id}/`],
  mintCloudVolumeCredentials: async () => ({
    access_key_id: "A",
    secret_access_key: "S",
    session_token: "T",
  }),
  retireCloudVolumeCredentials: async () => {},
}));

import { sizeVolumeInR2 } from "./storage";

const ID = "11111111-1111-4111-8111-111111111111";
const volume = {
  id: ID,
  bucket: "site-vmhome-weur",
  role: "home" as const,
  vm_id: null,
  owner_account_id: "22222222-2222-4222-8222-222222222222",
};
const enc = (key: string) => encodeURIComponent(key).replaceAll("%2F", "/");
const entry = (key: string, size: string | number) =>
  `<Contents><Key>${enc(key)}</Key><LastModified>2026-12-21T00:00:00.000Z</LastModified><ETag>"e"</ETag><Size>${size}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
/** a well-formed page */
const page = (prefix: string, entries: string[], next?: string, extra = "") =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>site-vmhome-weur</Name><Prefix>${enc(prefix)}</Prefix><KeyCount>${entries.length}</KeyCount><MaxKeys>1000</MaxKeys><EncodingType>url</EncodingType><IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${extra}${entries.join("")}</ListBucketResult>`;
const VOLS = `vols/${ID}/`;
const LOCK = `lock/vols/${ID}/`;

const measure = () =>
  sizeVolumeInR2(volume, {
    deadline: Date.now() + 10_000,
    signal: new AbortController().signal,
  });

beforeEach(() => {
  pages = [];
  requested.length = 0;
});

it("a valid empty volume measures 0", async () => {
  pages = [page(VOLS, []), page(LOCK, [])];
  await expect(measure()).resolves.toBe(0);
  expect(requested).toHaveLength(2);
});

it("well-formed pages: every page of both prefixes is summed", async () => {
  pages = [
    page(VOLS, [entry(`${VOLS}a`, 100), entry(`${VOLS}b c`, 20)], "tok1"),
    page(VOLS, [entry(`${VOLS}d`, 3)]),
    page(LOCK, [entry(`${LOCK}x`, 4)]),
  ];
  await expect(measure()).resolves.toBe(127);
  expect(requested[1]).toContain("continuation-token=tok1");
});

const malformed: Array<[string, string[]]> = [
  [
    "a 200 cut short inside an entry (IsTruncated false)",
    [
      page(VOLS, [entry(`${VOLS}a`, 100)]).replace(
        "</ListBucketResult>",
        "<Contents><Key>vols/x</Key><Si",
      ),
      page(LOCK, []),
    ],
  ],
  [
    "a 200 with an unfinished Contents element and IsTruncated false",
    [
      page(VOLS, [], undefined, "<Contents><Key>a</Key><Size>5</Size>"),
      page(LOCK, []),
    ],
  ],
  [
    "a 200 that isn't a listing at all",
    ["<html>gateway</html>", page(LOCK, [])],
  ],
  ["an empty 200", ["", page(LOCK, [])]],
  [
    "no IsTruncated",
    [
      page(VOLS, []).replace("<IsTruncated>false</IsTruncated>", ""),
      page(LOCK, []),
    ],
  ],
  ["an invalid size", [page(VOLS, [entry(`${VOLS}a`, "12x")]), page(LOCK, [])]],
  ["a negative size", [page(VOLS, [entry(`${VOLS}a`, -5)]), page(LOCK, [])]],
  ["an empty size", [page(VOLS, [entry(`${VOLS}a`, "")]), page(LOCK, [])]],
  [
    "an entry without a key",
    [
      page(VOLS, [entry(`${VOLS}a`, 5).replace(/<Key>.*<\/Key>/, "")]),
      page(LOCK, []),
    ],
  ],
  [
    "a key outside the prefix",
    [page(VOLS, [entry(`vols/other/a`, 5)]), page(LOCK, [])],
  ],
  [
    "KeyCount that doesn't match the entries",
    [
      page(VOLS, [entry(`${VOLS}a`, 5)]).replace(
        "<KeyCount>1</KeyCount>",
        "<KeyCount>2</KeyCount>",
      ),
      page(LOCK, []),
    ],
  ],
  [
    "a bad second page",
    [
      page(VOLS, [entry(`${VOLS}a`, 100)], "tok1"),
      page(VOLS, [entry(`${VOLS}b`, 5)]).slice(0, -40),
      page(LOCK, []),
    ],
  ],
  [
    "a Key and Size outside any entry (a lost Contents wrapper)",
    [
      page(VOLS, [], undefined, `<Key>${VOLS}a</Key><Size>100</Size>`),
      page(LOCK, []),
    ],
  ],
  [
    "a Key and Size outside any entry, beside a valid entry",
    [
      page(
        VOLS,
        [entry(`${VOLS}b`, 20)],
        undefined,
        `<Key>${VOLS}a</Key><Size>100</Size>`,
      ),
      page(LOCK, []),
    ],
  ],
  [
    "a key repeated on the next page",
    [
      page(VOLS, [entry(`${VOLS}a`, 100)], "tok1"),
      page(VOLS, [entry(`${VOLS}a`, 100)]),
      page(LOCK, []),
    ],
  ],
  [
    "a bad second prefix",
    [
      page(VOLS, [entry(`${VOLS}a`, 100)]),
      page(LOCK, [entry(`${LOCK}x`, "NaN")]),
    ],
  ],
];

it.each(malformed)(
  "%s: the measurement fails, never a smaller figure",
  async (_name, answers) => {
    pages = answers;
    await expect(measure()).rejects.toThrow(/incomplete or malformed page/);
  },
);
