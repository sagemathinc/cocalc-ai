/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

// A caller's idempotency key is validated (e.g. refused for a prefix reserved
// for the system) before anything changes: every managed-compute API
// function that validates it does so as its first statement, so a refusal
// never follows a write (review on #1802: deleteVolume and setVmTtl wrote,
// then threw).
describe("managed-compute idempotency keys", () => {
  const source = readFileSync(
    join(__dirname, "..", "conat/api/compute.ts"),
    "utf8",
  );
  // each function: its name, and its body up to the next top-level function
  const functions = [
    ...source.matchAll(
      /^(?:export )?async function (\w+)\([\s\S]*?^\)?\}?\)?(?:: [^{\n]+)? \{\n([\s\S]*?)^\}/gm,
    ),
  ];

  it("finds the functions", () => {
    expect(functions.length).toBeGreaterThan(20);
  });

  for (const [, name, body] of functions) {
    if (!body.includes("normalizeIdempotencyKey(")) continue;
    it(`${name} validates the key first`, () => {
      const first = body
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("//"));
      expect(first).toBe("normalizeIdempotencyKey(opts.idempotency_key);");
    });
  }
});
