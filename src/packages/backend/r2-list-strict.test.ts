/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The strict page parser (for listings whose figures are billed): each
// check on its own, with everything else about the page well formed.

import { parseR2ListPageStrict } from "./r2";

const entry = (key: string, size: number | string) =>
  `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`;
const page = (entries: string[], opts: { keyCount?: boolean } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name>${opts.keyCount === false ? "" : `<KeyCount>${entries.length}</KeyCount>`}<IsTruncated>false</IsTruncated>${entries.join("")}</ListBucketResult>`;

it("a well-formed page", () => {
  expect(
    parseR2ListPageStrict(page([entry("p/a", 3), entry("p/b%20c", 4)]), "p/"),
  ).toMatchObject({
    entries: [
      { key: "p/a", size: 3 },
      { key: "p/b c", size: 4 },
    ],
    isTruncated: false,
  });
  // (KeyCount is optional)
  expect(
    parseR2ListPageStrict(page([entry("p/a", 3)], { keyCount: false }), "p/")
      .entries,
  ).toHaveLength(1);
});

it("something before the listing", () => {
  expect(() =>
    parseR2ListPageStrict(`garbage${page([entry("p/a", 3)])}`, "p/"),
  ).toThrow(/incomplete or malformed/);
  expect(() =>
    parseR2ListPageStrict(
      `<Other/>${page([entry("p/a", 3)]).replace(/^<\?xml[^>]*\?>/, "")}`,
      "p/",
    ),
  ).toThrow(/no ListBucketResult/);
});

it("a page cut at an entry boundary (no KeyCount to tell)", () => {
  const full = page([entry("p/a", 3), entry("p/b", 4)], { keyCount: false });
  const cut = full.slice(0, full.indexOf("<Contents><Key>p/b"));
  expect(() => parseR2ListPageStrict(cut, "p/")).toThrow(/not closed/);
});

it("an entry without a key, with no prefix to check against", () => {
  expect(() =>
    parseR2ListPageStrict(page(["<Contents><Size>3</Size></Contents>"])),
  ).toThrow(/without a key/);
});

it("a key that doesn't decode", () => {
  expect(() => parseR2ListPageStrict(page([entry("p/%E0%A4%A", 3)]))).toThrow(
    /doesn't decode/,
  );
});

it("truncated without a continuation token", () => {
  expect(() =>
    parseR2ListPageStrict(
      page([]).replace(
        "<IsTruncated>false</IsTruncated>",
        "<IsTruncated>true</IsTruncated>",
      ),
    ),
  ).toThrow(/continuation token/);
});

it("a valid empty listing, with or without KeyCount, and an Owner in an entry", () => {
  expect(parseR2ListPageStrict(page([]), "p/").entries).toEqual([]);
  expect(
    parseR2ListPageStrict(page([], { keyCount: false }), "p/").entries,
  ).toEqual([]);
  // (an empty Prefix may be written either way)
  expect(
    parseR2ListPageStrict(
      page([]).replace("<Name>b</Name>", "<Name>b</Name><Prefix/>"),
    ).entries,
  ).toEqual([]);
  expect(
    parseR2ListPageStrict(
      page([
        "<Contents><Key>p/a</Key><Size>3</Size><Owner><ID>x</ID><DisplayName>y</DisplayName></Owner></Contents>",
      ]),
      "p/",
    ).entries,
  ).toMatchObject([{ key: "p/a", size: 3 }]);
});

const structural: Array<[string, string, RegExp]> = [
  [
    "a key listed twice (KeyCount 2)",
    page([entry("p/a", 100), entry("p/a", 100)]),
    /listed twice/,
  ],
  [
    "two sizes in one entry",
    page(["<Contents><Key>p/a</Key><Size>0</Size><Size>100</Size></Contents>"]),
    /Size more than once/,
  ],
  [
    "two keys in one entry",
    page(["<Contents><Key>p/a</Key><Key>p/b</Key><Size>1</Size></Contents>"]),
    /Key more than once/,
  ],
  [
    "IsTruncated true after false",
    page([]).replace(
      "<IsTruncated>false</IsTruncated>",
      "<IsTruncated>false</IsTruncated><IsTruncated>true</IsTruncated>",
    ),
    /IsTruncated more than once/,
  ],
  [
    "two KeyCounts",
    page([entry("p/a", 1)]).replace(
      "<KeyCount>1</KeyCount>",
      "<KeyCount>1</KeyCount><KeyCount>1</KeyCount>",
    ),
    /KeyCount more than once/,
  ],
  ["an empty Contents", page(["<Contents/>"]), /empty Contents/],
  [
    "a dangling Contents before the root closes",
    page([entry("p/a", 1), "<Contents>"]),
    /unclosed entry|not closed|stray/,
  ],
  [
    "an entry nested in an entry",
    page([
      "<Contents><Key>p/a</Key><Size>1</Size><Contents><Key>p/b</Key><Size>2</Size></Contents></Contents>",
    ]),
    /unclosed entry/,
  ],
  [
    "a second root",
    page([]) + page([]).replace(/^<\?xml[^>]*\?>/, ""),
    /not closed/,
  ],
  [
    "the root closed by another tag",
    page([entry("p/a", 1)]).replace("</ListBucketResult>", "</Other>"),
    /stray <\/Other>/,
  ],
  [
    "a stray < between fields",
    page(["<Contents><Key>p/a</Key>< <Size>1</Size></Contents>"]),
    /stray </,
  ],
  [
    "a mismatched closing tag",
    page(["<Contents><Key>p/a</Key><Size>1</Key></Contents>"]),
    /Size not closed/,
  ],
  [
    "text inside an entry",
    page(["<Contents>junk<Key>p/a</Key><Size>1</Size></Contents>"]),
    /unclosed entry/,
  ],
  [
    "a stray closing tag inside an entry",
    page(["<Contents><Key>p/a</Key><Size>1</Size></Owner></Contents>"]),
    /stray <\/Owner>/,
  ],
  [
    "text inside an Owner",
    page([
      "<Contents><Key>p/a</Key><Size>1</Size><Owner>junk<ID>x</ID></Owner></Contents>",
    ]),
    /unclosed Owner/,
  ],
  [
    "an Owner closed by another tag",
    page([
      "<Contents><Key>p/a</Key><Size>1</Size><Owner><ID>x</ID></Contents></Contents>",
    ]),
    /stray <\/Contents>/,
  ],
  [
    "a Key and Size outside any entry",
    page([]).replace(
      "<IsTruncated>false</IsTruncated>",
      "<IsTruncated>false</IsTruncated><Key>p/a</Key><Size>100</Size>",
    ),
    /misplaced Key/,
  ],
  [
    "a Size outside any entry, beside a valid one",
    page([entry("p/b", 20)]).replace(
      "<IsTruncated>false</IsTruncated>",
      "<IsTruncated>false</IsTruncated><Size>100</Size>",
    ),
    /misplaced Size/,
  ],
  [
    "a Key under an Owner",
    page([
      "<Contents><Key>p/a</Key><Size>1</Size><Owner><Key>p/b</Key></Owner></Contents>",
    ]),
    /misplaced Key/,
  ],
  [
    "a Size under an Owner",
    page([
      "<Contents><Key>p/a</Key><Size>1</Size><Owner><Size>9</Size></Owner></Contents>",
    ]),
    /misplaced Size/,
  ],
  [
    "a non-numeric KeyCount",
    page([]).replace("<KeyCount>0</KeyCount>", "<KeyCount>x</KeyCount>"),
    /KeyCount/,
  ],
  [
    "CommonPrefixes (no delimiter was asked)",
    page([]).replace(
      "<Name>b</Name>",
      "<Name>b</Name><CommonPrefixes><Prefix>p/</Prefix></CommonPrefixes>",
    ),
    /unexpected CommonPrefixes/,
  ],
];

it.each(structural)("%s: refused", (_name, xml, why) => {
  expect(() => parseR2ListPageStrict(xml, "p/")).toThrow(why);
});

it("several ChecksumAlgorithm fields in an entry are allowed (and not read)", () => {
  expect(
    parseR2ListPageStrict(
      page([
        "<Contents><Key>p/a</Key><Size>3</Size><ChecksumAlgorithm>CRC32</ChecksumAlgorithm><ChecksumAlgorithm>SHA256</ChecksumAlgorithm></Contents>",
      ]),
      "p/",
    ).entries,
  ).toMatchObject([{ key: "p/a", size: 3 }]);
});
