import { createHash } from "node:crypto";
import {
  RELEASE_APPROVAL_MAX_ENTRIES,
  canonicalReleaseApprovalBinding,
  normalizeReleaseApprovalBinding,
  releaseApprovalBindingSha256,
} from "./release-approval-binding";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C1 = "1".repeat(40);

function binding(over: Record<string, unknown> = {}) {
  return {
    site: "staging",
    action: "release.run",
    plan_sha256: A,
    commits: { tooling: C1 },
    digests: { cli: B, runner: A },
    ...over,
  };
}

test("normalizes case, whitespace and entry order", () => {
  expect(
    normalizeReleaseApprovalBinding(
      binding({
        site: " staging ",
        plan_sha256: A.toUpperCase(),
        digests: { runner: ` ${A} `, cli: B.toUpperCase() },
      }),
    ),
  ).toEqual(binding());
});

test("the hash is independent of key order and matches the documented form", () => {
  const h = releaseApprovalBindingSha256(binding());
  expect(
    releaseApprovalBindingSha256(binding({ digests: { runner: A, cli: B } })),
  ).toBe(h);
  const expected = createHash("sha256")
    .update(
      `cocalc-release-approval-binding-v1\n${canonicalReleaseApprovalBinding(binding())}`,
    )
    .digest("hex");
  expect(h).toBe(expected);
});

test.each([
  ["site", { site: "prod" }],
  ["action", { action: "release.rollback" }],
  ["plan", { plan_sha256: B }],
  ["commit", { commits: { tooling: "2".repeat(40) } }],
  ["extra commit", { commits: { tooling: C1, release: C1 } }],
  ["digest", { digests: { cli: A, runner: A } }],
  ["digest name", { digests: { cli: B, runner2: A } }],
])("changing the %s changes the hash", (_label, over) => {
  expect(releaseApprovalBindingSha256(binding(over))).not.toBe(
    releaseApprovalBindingSha256(binding()),
  );
});

test.each([
  ["missing site", { site: undefined }],
  ["uppercase site", { site: "Prod" }],
  ["site with spaces", { site: "my site" }],
  ["short plan", { plan_sha256: "abc" }],
  ["non-hex plan", { plan_sha256: "g".repeat(64) }],
  ["abbreviated commit", { commits: { tooling: "1234567" } }],
  ["empty commits", { commits: {} }],
  ["array digests", { digests: [A] }],
  ["bad digest name", { digests: { "Cli Tool": A } }],
  ["unknown field", { token: "x" }],
  [
    "too many digests",
    {
      digests: Object.fromEntries(
        Array.from({ length: RELEASE_APPROVAL_MAX_ENTRIES + 1 }, (_, i) => [
          `d${i}`,
          A,
        ]),
      ),
    },
  ],
])("rejects %s", (_label, over) => {
  expect(() => normalizeReleaseApprovalBinding(binding(over))).toThrow();
});

test("rejects non-objects", () => {
  for (const value of [null, undefined, "x", 1, []]) {
    expect(() => normalizeReleaseApprovalBinding(value)).toThrow();
  }
});
