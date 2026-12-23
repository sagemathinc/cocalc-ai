/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const send = jest.fn();
jest.mock("@cocalc/backend/r2", () => ({
  sendR2Request: (opts: any) => send(opts),
}));

import { describeVolumeList } from "./check-volume-list";
import { listVolumeObjects } from "./volume-list";

const auth = {
  endpoint: "https://r2.example.com",
  accessKey: "ak",
  secretKey: "sk",
  bucket: "the-bucket",
};
const PREFIX = "vols/x y/";

/** Written from S3's documentation, not recorded from R2. */
function page({
  keys = [],
  token,
  next,
  replace = {},
  extra = "",
}: {
  keys?: string[];
  token?: string;
  next?: string;
  /** other text for a part; undefined: without it */
  replace?: Record<string, string | undefined>;
  extra?: string;
} = {}): string {
  const parts: Record<string, string | undefined> = {
    Name: "the-bucket",
    Prefix: encodeURIComponent(PREFIX),
    MaxKeys: "1000",
    EncodingType: "url",
    KeyCount: `${keys.length}`,
    IsTruncated: `${!!next}`,
    ContinuationToken: token,
    NextContinuationToken: next,
    ...replace,
  };
  const xml = Object.entries(parts)
    .filter(([, text]) => text != null)
    .map(([name, text]) => `<${name}>${text}</${name}>`)
    .join("");
  const contents = keys
    .map(
      (key, i) =>
        `<Contents><Key>${encodeURIComponent(PREFIX + key)}</Key><Size>${i}</Size><ETag>&quot;e&quot;</ETag><Owner><ID>1</ID></Owner></Contents>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${xml}${contents}${extra}</ListBucketResult>`;
}
const answer = (...bodies: (string | [number, string])[]) => {
  send.mockReset();
  for (const body of bodies) {
    const [statusCode, text] = typeof body === "string" ? [200, body] : body;
    send.mockResolvedValueOnce({ statusCode, body: Buffer.from(text) });
  }
};
const list = (opts = {}) =>
  listVolumeObjects({ auth, prefix: PREFIX, ...opts });

test("all objects of all pages, each asked for with the token before", async () => {
  answer(
    page({ keys: ["HEAD", "é&<"], next: "t&amp;1" }),
    page({ keys: ["b"], token: "t&#38;1", next: "t2" }),
    page({ token: "t2" }),
  );
  expect(await list()).toEqual([
    { key: `${PREFIX}HEAD`, size: 0 },
    { key: `${PREFIX}é&<`, size: 1 },
    { key: `${PREFIX}b`, size: 0 },
  ]);
  expect(send.mock.calls.map(([{ query }]) => query)).toEqual(
    [undefined, "t&1", "t2"].map((token) => ({
      "list-type": "2",
      "encoding-type": "url",
      "max-keys": 1000,
      prefix: PREFIX,
      "continuation-token": token,
    })),
  );
  // none at all; parts that may be missing, or empty
  answer(page());
  expect(await list()).toEqual([]);
  answer(
    page({
      replace: {
        KeyCount: undefined,
        MaxKeys: undefined,
        ContinuationToken: "",
        NextContinuationToken: "",
      },
    }),
  );
  expect(await list()).toEqual([]);
});

/** Each would pass for "no objects", or for fewer, if it were read leniently. */
const unusable: [string, string | [number, string]][] = [
  ["nothing", ""],
  ["another document", "<html>busy</html>"],
  ["an error with status 200", "<Error><Code>InternalError</Code></Error>"],
  ["a list of something else", page().replace(/ListBucket/g, "ListParts")],
  ["another status", [204, page()]],
  ["cut off", page().slice(0, -5)],
  ["cut before the end", page().slice(0, -"</ListBucketResult>".length)],
  ["a tag that isn't closed", page().replace("</KeyCount>", "")],
  ["a tag that was never opened", page({ extra: "</Contents>" })],
  ["tags that cross", page({ extra: "<Contents><Key></Contents></Key>" })],
  ["text after the end", `${page()}x`],
  ["two documents", page() + page().slice(page().indexOf("<List"))],
  ["text between the parts", page({ extra: "x" })],
  ["a DOCTYPE", page().replace("\n", '<!DOCTYPE x [<!ENTITY a "b">]>')],
  ["an unknown entity", page({ replace: { Name: "&nbsp;" } })],
  ["a bare &", page({ replace: { MaxKeys: "a & b" } })],
  ["CDATA", page({ replace: { NextContinuationToken: "<![CDATA[t]]>" } })],
  ["another bucket", page({ replace: { Name: "other" } })],
  ["no bucket", page({ replace: { Name: undefined } })],
  ["another prefix", page({ replace: { Prefix: "vols/z/" } })],
  ["no prefix", page({ replace: { Prefix: undefined } })],
  ["a prefix that can't be decoded", page({ replace: { Prefix: "%" } })],
  ["no encoding", page({ replace: { EncodingType: undefined } })],
  ["a page of another list", page({ token: "t9" })],
  ["the end, and more", page({ replace: { NextContinuationToken: "t" } })],
  ["more, but no token", page({ replace: { IsTruncated: "true" } })],
  ["no word about the end", page({ replace: { IsTruncated: undefined } })],
  ["another word", page({ replace: { IsTruncated: "False" } })],
  ["two words", page({ extra: "<IsTruncated>false</IsTruncated>" })],
  ["parts in a part", page({ replace: { IsTruncated: "<a/>false" } })],
  ["a wrong count", page({ replace: { KeyCount: "1" } })],
  ["no number as the count", page({ replace: { KeyCount: "" } })],
  [
    "keys in groups",
    page({ extra: "<CommonPrefixes><Prefix>v</Prefix></CommonPrefixes>" }),
  ],
  ["an unknown part", page({ extra: "<Warning/>" })],
  ["objects a level too deep", page({ extra: "<X><Contents/></X>" })],
  ...(
    [
      ["an object without a key", "<Size>1</Size>"],
      ["an object with two keys", "<Key>K</Key><Key>K</Key><Size>1</Size>"],
      ["a key of another prefix", "<Key>vols/z/a</Key><Size>1</Size>"],
      ["a key that can't be decoded", "<Key>K%</Key><Size>1</Size>"],
      ["text in an object", "x<Key>K</Key><Size>1</Size>"],
      ["an object without a size", "<Key>K</Key>"],
      ["a size that is no number", "<Key>K</Key><Size>1e3</Size>"],
      [
        "a size that is too large",
        "<Key>K</Key><Size>99999999999999999</Size>",
      ],
    ] as const
  ).map(([name, entry]): [string, string] => [
    name,
    page({
      replace: { KeyCount: undefined },
      extra: `<Contents>${entry.replace(/K/g, (k, i) => (entry[i + 1] === "e" ? k : encodeURIComponent(`${PREFIX}a`)))}</Contents>`,
    }),
  ]),
];

test.each(unusable)("unusable: %s", async (_name, body) => {
  // as the only page
  answer(body);
  await expect(list()).rejects.toThrow("unusable list");
  // as a later one
  answer(page({ keys: ["a"], next: "t1" }), body);
  await expect(list()).rejects.toThrow("unusable list");
});

test("pages that don't get on, or have a key twice", async () => {
  answer(page({ next: "t1" }), page({ token: "t1", next: "t1" }));
  await expect(list()).rejects.toThrow("a page comes twice");
  answer(page({ keys: ["a"], next: "t1" }), page({ keys: ["a"], token: "t1" }));
  await expect(list()).rejects.toThrow("a key comes twice");
  // (the first page again)
  answer(page({ next: "t1" }), page());
  await expect(list()).rejects.toThrow("ContinuationToken");
  let n = 0;
  send.mockReset().mockImplementation(async ({ query }) => ({
    statusCode: 200,
    body: Buffer.from(
      page({ token: query["continuation-token"], next: `n${n++}` }),
    ),
  }));
  await expect(list()).rejects.toThrow("no end");
  expect(n).toBe(10_000);
}, 60_000);

test("an answer that is too long isn't read", async () => {
  answer(page({ extra: " ".repeat(8 * 1024 * 1024) }));
  await expect(list()).rejects.toThrow("too long");
});

test("no page is asked for once it is aborted", async () => {
  const stop = new AbortController();
  send.mockReset().mockImplementation(async () => {
    stop.abort();
    return { statusCode: 200, body: Buffer.from(page({ next: "t1" })) };
  });
  await expect(list({ signal: stop.signal })).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

describe("the check for operators", () => {
  const describeList = () =>
    describeVolumeList({ auth, prefix: PREFIX, pageSize: 2 });

  test("tells the form of a list, and nothing that is in it", async () => {
    answer(
      page({ keys: ["secret-a", "secret-b"], next: "secret-t" }),
      page({ keys: ["secret-c"], token: "secret-t" }),
    );
    const form = await describeList();
    expect(form).toMatchObject({ ok: true, objects: 3 });
    expect(form.pages).toHaveLength(2);
    expect(form.pages[0].parts.Contents).toEqual({ present: 2, empty: 0 });
    expect(form.pages[0].object_parts.Key).toEqual({ present: 2, empty: 0 });
    expect(form.pages[0].parts).not.toHaveProperty("ContinuationToken");
    expect(form.pages[1].parts).not.toHaveProperty("NextContinuationToken");
    expect(send.mock.calls[0][0].query["max-keys"]).toBe(2);
    expect(JSON.stringify(form)).not.toMatch(/secret|bucket|vols|ak|sk/);
  });

  test("also of one that is refused, with the reason", async () => {
    answer(
      page({
        replace: { NextContinuationToken: "" },
        extra: "<Secret-1/><StartAfter/>",
      }),
    );
    const form = await describeList();
    expect(form).toMatchObject({
      ok: false,
      problem: expect.stringContaining("an unknown part"),
    });
    expect(form.pages[0].parts).toMatchObject({
      NextContinuationToken: { present: 1, empty: 1 },
      StartAfter: { present: 1, empty: 1 },
      "(another name)": { present: 1, empty: 1 },
    });
    // one page shows too little
    answer(page({ keys: ["a"] }));
    expect(await describeList()).toMatchObject({ ok: false });
    send.mockReset().mockRejectedValue(new Error("secret-bucket: refused"));
    expect(await describeList()).toEqual({
      ok: false,
      problem: "the request failed",
      pages: [],
    });
  });
});
