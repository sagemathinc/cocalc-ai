/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  billingWithVolumeRate,
  volumeBillingTermsStart,
} from "./volume-billing-terms";

const rate = (hourly: string, version = 1) => ({
  hourly_cost_usd: hourly,
  pricing_snapshot: { version, components: [] },
});
const t0 = new Date("2026-12-01T00:00:00Z");
const t1 = new Date("2026-12-02T00:00:00Z");

describe("billingWithVolumeRate", () => {
  it("a new rate or a new snapshot starts now", () => {
    const billing = { rate: rate("0.36"), rate_since: t0.toISOString() };
    expect(billingWithVolumeRate(billing, rate("0.72"), t1).rate_since).toBe(
      t1.toISOString(),
    );
    expect(billingWithVolumeRate(billing, rate("0.36", 2), t1).rate_since).toBe(
      t1.toISOString(),
    );
  });

  it("the same rate and snapshot keep their start (a retried request moves nothing)", () => {
    const billing = { rate: rate("0.36"), rate_since: t0.toISOString() };
    expect(billingWithVolumeRate(billing, rate("0.36"), t1).rate_since).toBe(
      t0.toISOString(),
    );
  });
});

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
