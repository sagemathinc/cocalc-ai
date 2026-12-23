/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { EXTRAS } from "@cocalc/util/db-schema/site-settings-extras";
import { parseCloudHomeBuckets } from "./cloud-home-buckets";

const valid = EXTRAS.managed_vm_home_buckets.valid as (
  value: string,
) => boolean;

test("a list of region=bucket, at most one per region", () => {
  expect(
    parseCloudHomeBuckets(" weur=x-vmhome-weur,\n ENAM=x-vmhome-enam "),
  ).toEqual([
    { region: "weur", bucket: "x-vmhome-weur" },
    { region: "enam", bucket: "x-vmhome-enam" },
  ]);
  for (const none of ["", " ", undefined, null]) {
    expect(parseCloudHomeBuckets(none)).toEqual([]);
  }
  expect(valid("")).toBe(true);
  expect(valid("weur=x-vmhome-weur")).toBe(true);
});

test("one wrong entry makes the whole list invalid", () => {
  for (const bad of [
    "x-vmhome-weur",
    "europe=x-vmhome",
    "=x-vmhome",
    "weur=",
    "weur=ab",
    "weur=X-vmhome",
    "weur=x/../y",
    "weur=x.y",
    "weur=abc=def",
    "weur=abc,weur=def",
    "weur=abc,enam=abc",
  ]) {
    expect(() => parseCloudHomeBuckets(`oc=good-one,${bad}`)).toThrow(
      /not region=bucket|listed twice/,
    );
    expect(valid(bad.includes(",") ? bad : `oc=good-one,${bad}`)).toBe(false);
  }
});
