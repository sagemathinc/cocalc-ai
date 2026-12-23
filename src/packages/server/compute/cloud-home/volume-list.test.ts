/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const send = jest.fn();
jest.mock("@cocalc/backend/r2", () => ({
  sendR2Request: (opts: any) => send(opts),
}));

import { describeVolumeList } from "./check-volume-list";
import { listVolumeObjects, UnusableListError } from "./volume-list";

const auth = {
  endpoint: "https://r2.example.com",
  accessKey: "ak",
  secretKey: "sk",
  bucket: "the-bucket",
};
const PREFIX = "vols/x y/";

function object(key: string, extra = ""): string {
  return `<Contents><Key>${PREFIX}${key}</Key><Size>1</Size>${extra}</Contents>`;
}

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

/** Each would pass for "no objects", or for fewer, if it were read leniently. As the
 * only page (`token` is undefined), and as a later one with the right token: so
 * nothing else is wrong with it. */
type Body = string | [number, string];
type Part = Record<string, string | undefined>;
const unusable: [
  name: string,
  reason: string,
  body: (token?: string) => Body,
][] = [
  ["nothing", "well-formed", () => ""],
  ["another document", "it is no list", () => "<html>busy</html>"],
  [
    "an error with status 200",
    "it is no list",
    () => "<Error><Code>InternalError</Code></Error>",
  ],
  [
    "a list of something else",
    "it is no list",
    (token) => page({ token }).replace(/ListBucket/g, "ListParts"),
  ],
  ["another status", "its status is 204", (token) => [204, page({ token })]],
  ...(
    [
      ["cut off", (xml) => xml.slice(0, -5)],
      [
        "cut before the end",
        (xml) => xml.slice(0, -"</ListBucketResult>".length),
      ],
      ["a tag that isn't closed", (xml) => xml.replace("</KeyCount>", "")],
      ["text after the end", (xml) => `${xml}x`],
      ["two documents", (xml) => xml + xml.slice(xml.indexOf("<List"))],
    ] as [string, (xml: string) => string][]
  ).map(([name, change]): (typeof unusable)[0] => [
    name,
    "well-formed",
    (token) => change(page({ token })),
  ]),
  [
    "a DOCTYPE",
    "DOCTYPE",
    (token) => page({ token }).replace("\n", '<!DOCTYPE x [<!ENTITY a "b">]>'),
  ],
  ...(
    [
      ["an unknown entity", "well-formed", { Name: "&nbsp;" }],
      ["a bare &", "well-formed", { MaxKeys: "a & b" }],
      ["CDATA", "CDATA", { NextContinuationToken: "<![CDATA[t]]>" }],
      ["another bucket", ": Name", { Name: "other" }],
      ["no bucket", ": Name", { Name: undefined }],
      ["another prefix", ": Prefix", { Prefix: "vols/z/" }],
      ["no prefix", ": Prefix", { Prefix: undefined }],
      ["a prefix that can't be decoded", ": Prefix", { Prefix: "%" }],
      ["no encoding", ": EncodingType", { EncodingType: undefined }],
      [
        "a page of another list",
        ": ContinuationToken",
        { ContinuationToken: "t9" },
      ],
      [
        "the end, and more",
        "more, although it ends",
        { NextContinuationToken: "t" },
      ],
      [
        "more, but no token",
        ": NextContinuationToken",
        { IsTruncated: "true" },
      ],
      ["no word about the end", ": IsTruncated", { IsTruncated: undefined }],
      ["another word", ": IsTruncated", { IsTruncated: "False" }],
      [
        "parts in a part",
        "IsTruncated isn't only text",
        { IsTruncated: "<a/>false" },
      ],
      ["a wrong count", ": KeyCount", { KeyCount: "1" }],
      ["no number as the count", ": KeyCount", { KeyCount: "" }],
      ["asked for no keys", ": MaxKeys", { MaxKeys: "0" }],
      ["asked for fewer keys", ": MaxKeys", { MaxKeys: "999" }],
      ["no number of keys", ": MaxKeys", { MaxKeys: "" }],
      [
        "an object in the number of keys",
        "MaxKeys isn't only text",
        { MaxKeys: `1000${object("a")}`, KeyCount: undefined },
      ],
    ] as [string, string, Part][]
  ).map(([name, reason, replace]): (typeof unusable)[0] => [
    name,
    reason,
    (token) => page({ token, replace }),
  ]),
  ...(
    [
      ["a tag that was never opened", "well-formed", "</Contents>"],
      ["tags that cross", "well-formed", "<Contents><Key></Contents></Key>"],
      ["text between the parts", "an unknown part", "x"],
      [
        "keys in groups",
        "an unknown part",
        "<CommonPrefixes><Prefix>v</Prefix></CommonPrefixes>",
      ],
      ["an unknown part", "an unknown part", "<Warning/>"],
      [
        "an object in an unknown part",
        "an unknown part",
        `<X>${object("a")}</X>`,
      ],
      [
        "two words",
        "IsTruncated is there twice",
        "<IsTruncated>false</IsTruncated>",
      ],
      [
        "two numbers of keys",
        "MaxKeys is there twice",
        "<MaxKeys>1000</MaxKeys>",
      ],
      [
        "an object in another one",
        "an object in another one",
        object("a", object("b")),
      ],
      [
        "an object deep in another one",
        "an object in another one",
        object("a", `<Owner>${object("b")}</Owner>`),
      ],
      [
        "an object without a key",
        ": Key",
        "<Contents><Size>1</Size></Contents>",
      ],
      [
        "an object with two keys",
        ": Key",
        object("a", "<Key>vols/x y/b</Key>"),
      ],
      [
        "a key of another prefix",
        ": Key",
        "<Contents><Key>vols/z/a</Key><Size>1</Size></Contents>",
      ],
      [
        "a key that can't be decoded",
        ": Key",
        "<Contents><Key>vols/x y/%</Key><Size>1</Size></Contents>",
      ],
      ["text in an object", ": Key", object("a", "x")],
      [
        "an object without a size",
        ": Size",
        "<Contents><Key>vols/x y/a</Key></Contents>",
      ],
      [
        "a size that is no number",
        ": Size",
        "<Contents><Key>vols/x y/a</Key><Size>1e3</Size></Contents>",
      ],
      [
        "a size that is too large",
        ": Size",
        "<Contents><Key>vols/x y/a</Key><Size>99999999999999999</Size></Contents>",
      ],
    ] as [string, string, string][]
  ).map(([name, reason, extra]): (typeof unusable)[0] => [
    name,
    reason,
    (token) => page({ token, replace: { KeyCount: undefined }, extra }),
  ]),
];

test.each(unusable)("unusable: %s", async (_name, reason, body) => {
  const message = async () => {
    const err = await list().then(
      () => undefined,
      (err) => err,
    );
    expect(err).toBeInstanceOf(UnusableListError);
    return err.message;
  };
  // as the only page
  answer(body());
  expect(await message()).toContain(reason);
  // as a later one
  answer(page({ keys: ["a0"], next: "t1" }), body("t1"));
  expect(await message()).toContain(reason);
  expect(send).toHaveBeenCalledTimes(2);
});

test("more objects than asked for", async () => {
  const replace = { MaxKeys: "2" };
  const more = "more objects than asked for";
  const two = page({ keys: ["a", "b"], replace, next: "t1" });
  answer(page({ keys: ["a", "b", "c"], replace }));
  await expect(list({ pageSize: 2 })).rejects.toThrow(more);
  answer(two, page({ keys: ["c", "d", "e"], replace, token: "t1" }));
  await expect(list({ pageSize: 2 })).rejects.toThrow(more);
  answer(two, page({ keys: ["c", "d"], replace, token: "t1" }));
  expect(await list({ pageSize: 2 })).toHaveLength(4);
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
  // (as asked for)
  const replace = { MaxKeys: "2" };
  const describeList = () =>
    describeVolumeList({ auth, prefix: PREFIX, pageSize: 2 });

  test("tells the form of a list, and nothing that is in it", async () => {
    answer(
      page({ keys: ["secret-a", "secret-b"], next: "secret-t", replace }),
      page({ keys: ["secret-c"], token: "secret-t", replace }),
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
        replace: { ...replace, NextContinuationToken: "" },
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
    answer(page({ keys: ["a"], replace }));
    expect(await describeList()).toMatchObject({
      ok: false,
      problem: "it has only one page",
    });
    send.mockReset().mockRejectedValue(new Error("secret-bucket: refused"));
    expect(await describeList()).toEqual({
      ok: false,
      problem: "the request failed",
      pages: [],
    });
  });
});
