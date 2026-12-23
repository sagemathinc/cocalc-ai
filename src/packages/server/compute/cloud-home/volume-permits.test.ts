/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Permits, type Permit } from "./volume-permits";

const make = () =>
  new Permits<"test", { id: string; n: number }>("test", "nothing was allowed");

test("a permit is used once, and only then is known as used", () => {
  const permits = make();
  const permit = permits.issue({ id: "a", n: 1 });
  expect(permits.afterUse(permit)).toBeUndefined();
  expect(permits.use(permit)).toEqual({ id: "a", n: 1 });
  expect(() => permits.use(permit)).toThrow("this test was used already");
  expect(permits.afterUse(permit)).toEqual({ id: "a", n: 1 });
});

test("nothing that wasn't issued here passes for one", () => {
  const permits = make();
  const permit = permits.issue({ id: "a", n: 1 });
  for (const other of [
    { ...permit },
    structuredClone(permit),
    Object.create(permit),
    { permits: "test", id: "a", n: 1 },
    make().issue({ id: "a", n: 1 }),
    undefined,
    null,
    "test",
  ] as Permit<"test">[]) {
    expect(() => permits.use(other)).toThrow("nothing was allowed");
    expect(permits.afterUse(other)).toBeUndefined();
  }
});

test("what it is for can't be changed, by whoever asked for it or holds it", () => {
  const permits = make();
  const about = { id: "a", n: 1 };
  const permit = permits.issue(about);
  about.id = "b";
  expect(() => Object.assign(permit, { id: "b" })).toThrow(TypeError);
  const used = permits.use(permit);
  expect(() => Object.assign(used, { id: "b" })).toThrow(TypeError);
  expect(permits.afterUse(permit)).toEqual({ id: "a", n: 1 });
});
