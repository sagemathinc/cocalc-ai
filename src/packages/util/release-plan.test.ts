import { createHash } from "node:crypto";
import {
  RELEASE_PLAN_MAX_BYTES,
  canonicalReleasePlan,
  releasePlanSha256,
  releaseSiteFromDns,
} from "./release-plan";

test("canonical form sorts keys at every level and keeps array order", () => {
  expect(
    canonicalReleasePlan({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }),
  ).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
});

test("the hash ignores key order and matches the documented form", () => {
  const a = { steps: [{ host: "h1" }, { host: "h2" }], title: "t" };
  const b = { title: "t", steps: [{ host: "h1" }, { host: "h2" }] };
  expect(releasePlanSha256(a)).toBe(releasePlanSha256(b));
  expect(releasePlanSha256(a)).toBe(
    createHash("sha256")
      .update(`cocalc-release-plan-v1\n${canonicalReleasePlan(a)}`)
      .digest("hex"),
  );
  // array order is meaningful (host order)
  expect(
    releasePlanSha256({ steps: [{ host: "h2" }, { host: "h1" }], title: "t" }),
  ).not.toBe(releasePlanSha256(a));
});

test.each([
  ["array", []],
  ["string", "x"],
  ["null", null],
  ["undefined value", { a: undefined }],
  ["NaN", { a: NaN }],
  ["Infinity", { a: Infinity }],
  ["function", { a: () => 1 }],
  ["Date", { a: new Date(0) }],
  ["too deep", JSON.parse("[".repeat(40) + "]".repeat(40))],
])("rejects %s", (_label, plan) => {
  expect(() =>
    releasePlanSha256(
      Array.isArray(plan) && plan.length ? { deep: plan } : plan,
    ),
  ).toThrow();
});

test("rejects plans over the size limit", () => {
  expect(() =>
    releasePlanSha256({ x: "a".repeat(RELEASE_PLAN_MAX_BYTES + 1) }),
  ).toThrow("at most");
});

test.each([
  ["cocalc.example", "cocalc.example"],
  ["  Staging.Cocalc.Example ", "staging.cocalc.example"],
  ["https://cocalc.example/base", "cocalc.example"],
  ["http://localhost:7001", "localhost"],
  ["[::1]:8443", "::1"],
  ["https://[2001:db8::1]/base", "2001:db8::1"],
  ["bad host name", undefined],
  ["", undefined],
  [undefined, undefined],
])("site from dns %p", (dns, site) => {
  expect(releaseSiteFromDns(dns)).toBe(site);
});
