/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { volumeBillingTermsStart } from "./volume-billing-terms";

const t0 = new Date("2026-12-01T00:00:00Z");
const t1 = new Date("2026-12-02T00:00:00Z");

describe("volumeBillingTermsStart", () => {
  it("the first purchase starts at ready_at; a later one at the latest change", () => {
    const ready_at = new Date("2026-11-30T00:00:00Z");
    expect(
      volumeBillingTermsStart({ ready_at, metadata: { billing: {} } } as any),
    ).toEqual(ready_at);
    expect(
      volumeBillingTermsStart({
        ready_at,
        metadata: {
          billing: {
            rate_since: t0.toISOString(),
            funding_since: t1.toISOString(),
          },
        },
      } as any),
    ).toEqual(t1);
  });
});
