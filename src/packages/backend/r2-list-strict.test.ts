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
