/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Listing R2, with the real request code: only the answers are made up.

import { EventEmitter } from "node:events";
import https from "node:https";
import { listR2ObjectKeys } from "./r2";
import { parseR2ListPage, readR2ListPages } from "./r2-list";

const auth = {
  endpoint: "https://r2.example.com",
  accessKey: "a",
  secretKey: "s",
  bucket: "bucket",
};
/** one answer for each request, with the status 200 */
const answers: string[] = [];
const asked: URLSearchParams[] = [];

beforeEach(() => {
  answers.length = 0;
  asked.length = 0;
  jest.spyOn(https, "request").mockImplementation((opts: any, done: any) => {
    const req: any = new EventEmitter();
    req.destroy = () => {};
    req.write = () => {};
    req.end = () => {
      asked.push(new URL(`https://r2.example.com${opts.path}`).searchParams);
      const res: any = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      setImmediate(() => {
        done(res);
        res.emit("data", Buffer.from(answers.shift() ?? ""));
        res.emit("end");
      });
    };
    return req;
  });
});
afterEach(() => jest.restoreAllMocks());

const object = (key: string, size = 1) =>
  `<Contents><Key>${key}</Key><LastModified>2026-12-01T00:00:00.000Z</LastModified><ETag>&quot;e&quot;</ETag><Size>${size}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
const LAST = "<IsTruncated>false</IsTruncated>";
const more = (token: string) =>
  `<IsTruncated>true</IsTruncated><NextContinuationToken>${token}</NextContinuationToken>`;
const page = (keys: string[], end = LAST) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name><Prefix>p/</Prefix>${keys
    .map((key) => object(key))
    .join(
      "",
    )}${end}<MaxKeys>1000</MaxKeys><KeyCount>${keys.length}</KeyCount></ListBucketResult>`;
const list = (limit?: number) =>
  listR2ObjectKeys({ auth, prefix: "p/", ...(limit ? { limit } : {}) });

test("the keys of all pages, each asked for with the token before it", async () => {
  answers.push(
    page(["p/a%20b", "p/c%2Bd"], more("t&amp;1")),
    page([], more("t2")),
    page(["p/%C3%A9"]),
  );
  expect(await list()).toEqual(["p/a b", "p/c+d", "p/é"]);
  expect(asked.map((q) => q.get("continuation-token"))).toEqual([
    null,
    "t&1",
    "t2",
  ]);
  expect(asked[0].get("prefix")).toBe("p/");
  expect(asked[0].get("max-keys")).toBeNull();
});

test("no objects, only if R2 says so", async () => {
  answers.push(page([]));
  expect(await list()).toEqual([]);
  // (without the count, which isn't needed for that)
  answers.push(`<ListBucketResult>${LAST}</ListBucketResult>`);
  expect(await list()).toEqual([]);
});

test("a limit ends it, without asking for the rest", async () => {
  answers.push(
    page(["p/a", "p/b"], more("t1")),
    page(["p/c", "p/d"], more("t2")),
  );
  expect(await list(3)).toEqual(["p/a", "p/b", "p/c"]);
  expect(asked.map((q) => q.get("max-keys"))).toEqual(["3", "1"]);
  expect(await listR2ObjectKeys({ auth, prefix: "p/", limit: 0 })).toEqual([]);
  expect(asked).toHaveLength(2);
});

const whole = page(["p/a"]);
const unusable: [string, string][] = [
  ["nothing", ""],
  ["another page", "<html><body>Bad gateway</body></html>"],
  ["an error", "<Error><Code>InternalError</Code></Error>"],
  ["only the root", "<ListBucketResult></ListBucketResult>"],
  ["an empty root", "<ListBucketResult/>"],
  ["cut off", whole.slice(0, -10)],
  ["cut off in an object", whole.slice(0, whole.indexOf("<Size>"))],
  ["two answers", whole + whole],
  ["no IsTruncated", page(["p/a"], "")],
  ["an empty IsTruncated", page(["p/a"], "<IsTruncated/>")],
  ["another IsTruncated", page(["p/a"], "<IsTruncated>no</IsTruncated>")],
  ["two IsTruncated", page(["p/a"], LAST + more("t"))],
  ["more, but no token", page(["p/a"], "<IsTruncated>true</IsTruncated>")],
  ["more, but an empty token", page(["p/a"], more(""))],
  ["a wrong count", whole.replace("<KeyCount>1<", "<KeyCount>2<")],
  [
    "two counts",
    whole.replace("<KeyCount>", "<KeyCount>1</KeyCount><KeyCount>"),
  ],
  ["an object without a key", whole.replace("<Key>p/a</Key>", "")],
  ["an empty key", whole.replace("p/a", "")],
  ["two keys", whole.replace("<Size>", "<Key>p/b</Key><Size>")],
  ["an object without a size", whole.replace("<Size>1</Size>", "")],
  ["a size that is no number", whole.replace("<Size>1<", "<Size>-1<")],
  ["an object that doesn't end", whole.replace("</Contents>", "")],
  ["a key outside an object", whole.replace(LAST, `${LAST}<Key>p/b</Key>`)],
  ["a key of another prefix", page(["q/a"])],
  ["a key that can't be decoded", page(["p/%E0%A4%A"])],
  ["an unknown entity", page(["p/&nope;"])],
  ["the same key twice", page(["p/a", "p/a"])],
];
test.each(unusable)("unusable: %s", async (_, answer) => {
  answers.push(answer);
  await expect(list()).rejects.toThrow("R2 sent an unusable list");
  // also as a later page: what came before isn't returned
  answers.push(page(["p/0"], more("t1")), answer);
  await expect(list()).rejects.toThrow("R2 sent an unusable list");
  expect(answers).toEqual([]);
});

test("pages that don't get on, or never end", async () => {
  answers.push(page(["p/a"], more("t1")), page(["p/b"], more("t1")));
  await expect(list()).rejects.toThrow("a page comes twice");
  answers.push(page(["p/a"], more("t1")), page(["p/a"]));
  await expect(list()).rejects.toThrow("a key comes twice");
  let n = 0;
  const endless = readR2ListPages(
    async () => page([`p/${++n}`], more(`t${n}`)),
    "p/",
    5,
  );
  await expect(
    (async () => {
      for await (const _ of endless);
    })(),
  ).rejects.toThrow("no end");
  expect(n).toBe(5);
});

test("the sizes come with the keys", () => {
  const xml = `<ListBucketResult>${object("a", 5)}${object("b", 0)}${LAST}</ListBucketResult>`;
  expect(parseR2ListPage(xml)).toEqual({
    objects: [
      { key: "a", size: 5 },
      { key: "b", size: 0 },
    ],
  });
});
