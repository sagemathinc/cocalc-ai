/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  volumeBillingTermsStart,
  volumeBillingTermsVersion,
} from "./volume-billing-terms";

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

  it("growth is charged from when the provider confirmed it, a later repricing from its own time", () => {
    const start = (resized_at: Date, rate_since: Date) =>
      volumeBillingTermsStart({
        ready_at: new Date("2026-11-30T00:00:00Z"),
        resized_at,
        metadata: { billing: { rate_since: rate_since.toISOString() } },
      } as any);
    expect(start(t1, t0)).toEqual(t1);
    expect(start(t0, t1)).toEqual(t1);
  });

  it("a switch with no time of its own: from the last billing update, only while billing is closed or mid-switch", () => {
    const start = (billing_state: string, funding_since?: string) =>
      volumeBillingTermsStart({
        ready_at: t0,
        billing_updated_at: t1,
        billing_state,
        metadata: { billing: { funding_since } },
      } as any);
    expect(start("transitioning")).toEqual(t1);
    expect(start("closed")).toEqual(t1);
    expect(start("storage")).toEqual(t0);
    expect(start("transitioning", t0.toISOString())).toEqual(t0);
  });
});

describe("volumeBillingTermsVersion", () => {
  it("is the latest change on the row, and never the last billing update, which would make it go back later", () => {
    const row = (set: any = {}, billing: any = {}) =>
      volumeBillingTermsVersion({
        created_at: new Date("2026-11-29T00:00:00Z"),
        billing_updated_at: new Date("2026-12-09T00:00:00Z"),
        billing_state: "closed",
        ...set,
        metadata: { billing },
      } as any);
    expect(row()).toEqual(new Date("2026-11-29T00:00:00Z"));
    expect(row({ ready_at: t0 })).toEqual(t0);
    expect(row({ ready_at: t0, resized_at: t1 })).toEqual(t1);
    expect(row({ ready_at: t0 }, { rate_since: t1.toISOString() })).toEqual(t1);
    expect(row({ ready_at: t0 }, { funding_since: t1.toISOString() })).toEqual(
      t1,
    );
  });
});
