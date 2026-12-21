/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { buildMembershipAnalyticsView } from "./membership-analytics-view";
import {
  addSiteLicenseRevenueToAnalyticsView,
  buildSiteLicenseAccountingView,
  siteLicenseAccountingTotals,
  siteLicenseNonUsdTotals,
} from "./site-license-revenue-analytics-view";

const contracted = (day: string, amount_cents: number, currency = "usd") => ({
  day,
  measure: "contracted" as const,
  currency,
  amount_cents,
  source_count: 1,
});

const tiers = [{ id: "pro", label: "Pro", priority: 30 }];
const siteAssignment = {
  day: "2026-08-24",
  channel: "site" as const,
  membership_class: "pro",
  billing_interval: "fixed" as const,
  lifecycle: "first_paid" as const,
  tier_change: "none" as const,
  active_memberships: 2,
  purchased_capacity: 0,
  revenue_cents: 0,
  fact_count: 1,
};

describe("site-license revenue analytics view", () => {
  it("keeps tier counts separate from unallocated site-license revenue", () => {
    const view = addSiteLicenseRevenueToAnalyticsView({
      view: buildMembershipAnalyticsView({
        rows: [siteAssignment],
        tiers,
        breakdown: "tier",
        start: "2026-08-24",
        end: "2026-08-24",
      }),
      rows: [contracted("2026-08-24", 1250)],
      breakdown: "tier",
      comparisonDays: 0,
    });

    expect(view.series.map(({ label }) => label)).toEqual([
      "Pro",
      "Site license",
    ]);
    expect(view.summary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "total",
          activeMemberships: 2,
          revenueCents: 1250,
        }),
        expect.objectContaining({
          label: "Site license",
          countApplicable: false,
          activeMemberships: 0,
          revenueCents: 1250,
        }),
      ]),
    );
  });

  it("merges revenue with the site channel at channel granularity", () => {
    const view = addSiteLicenseRevenueToAnalyticsView({
      view: buildMembershipAnalyticsView({
        rows: [siteAssignment],
        tiers,
        breakdown: "channel",
        start: "2026-08-24",
        end: "2026-08-24",
      }),
      rows: [contracted("2026-08-24", 1250)],
      breakdown: "channel",
      comparisonDays: 0,
    });

    expect(view.series).toHaveLength(1);
    expect(view.summary[1]).toMatchObject({
      label: "Site license",
      activeMemberships: 2,
      revenueCents: 1250,
    });
  });

  it("keeps the three accounting measures as distinct series and totals", () => {
    const rows = [
      contracted("2026-08-23", 100),
      contracted("2026-08-24", 150),
      {
        day: "2026-08-24",
        measure: "invoiced" as const,
        currency: "usd",
        amount_cents: 500,
        source_count: 1,
      },
      {
        day: "2026-08-24",
        measure: "collected" as const,
        currency: "usd",
        amount_cents: 450,
        source_count: 1,
      },
    ];
    const view = buildSiteLicenseAccountingView({
      rows,
      start: "2026-08-23",
      end: "2026-08-24",
      comparisonDays: 0,
    });

    expect(view.series.map(({ label }) => label)).toEqual([
      "Contracted",
      "Invoiced",
      "Cash collected (gross)",
    ]);
    expect(
      view.series.map(({ current }) => current.at(-1)?.revenueCents),
    ).toEqual([150, 500, 450]);
    expect(
      siteLicenseAccountingTotals({
        rows,
        start: "2026-08-23",
        end: "2026-08-24",
      }),
    ).toEqual({ contracted: 250, invoiced: 500, collected: 450 });
  });

  it("never merges non-USD site-license amounts into USD figures", () => {
    const rows = [
      contracted("2026-08-24", 1250),
      contracted("2026-08-24", 99_900, "gbp"),
      {
        day: "2026-08-24",
        measure: "collected" as const,
        currency: "gbp",
        amount_cents: 50_000,
        source_count: 1,
      },
    ];
    const view = addSiteLicenseRevenueToAnalyticsView({
      view: buildMembershipAnalyticsView({
        rows: [siteAssignment],
        tiers,
        breakdown: "channel",
        start: "2026-08-24",
        end: "2026-08-24",
      }),
      rows,
      breakdown: "channel",
      comparisonDays: 0,
    });
    expect(view.summary[1]).toMatchObject({ revenueCents: 1250 });

    const accounting = buildSiteLicenseAccountingView({
      rows,
      start: "2026-08-24",
      end: "2026-08-24",
      comparisonDays: 0,
    });
    expect(
      accounting.series.map(({ current }) => current.at(-1)?.revenueCents),
    ).toEqual([1250, 0, 0]);
    expect(
      siteLicenseAccountingTotals({
        rows,
        start: "2026-08-24",
        end: "2026-08-24",
      }),
    ).toEqual({ contracted: 1250, invoiced: 0, collected: 0 });
    expect(
      siteLicenseNonUsdTotals({
        rows,
        start: "2026-08-24",
        end: "2026-08-24",
      }),
    ).toEqual([
      { currency: "gbp", measure: "contracted", amount_cents: 99_900 },
      { currency: "gbp", measure: "collected", amount_cents: 50_000 },
    ]);
  });
});
