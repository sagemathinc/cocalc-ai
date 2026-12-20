/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import type { CommercialOrderDiagnostics } from "@cocalc/util/commercial-orders";

const set = jest.fn();
const labels = jest.fn((..._args: string[]) => ({ set }));

jest.mock("@cocalc/backend/metrics", () => ({
  newGauge: () => ({ labels, set: jest.fn() }),
  newCounter: () => ({ labels }),
  newHistogram: () => ({ observe: jest.fn() }),
}));

import { updateCommercialQueueMetrics } from "./observability";

function amounts(invoice_outstanding: string, invoice_overdue = "0") {
  return {
    invoice_outstanding,
    invoice_overdue,
    fulfilled_invoice_outstanding: "0",
    uninvoiced_pipeline: "0",
    paid_unfulfilled_order_value: "0",
    open_order_value: "0",
  };
}

function diagnostics(
  overrides: Partial<CommercialOrderDiagnostics>,
): CommercialOrderDiagnostics {
  return {
    generated_at: "2026-12-01T00:00:00.000Z",
    counts: {},
    amounts: {},
    reconciliation: {
      provider_local_mismatch_count: 0,
      oldest_reconciliation_lag_seconds: 0,
    },
    stale_invoice_ids: [],
    inconsistent_order_ids: [],
    ...overrides,
  } as CommercialOrderDiagnostics;
}

function amountSeries(): Record<string, number> {
  const series: Record<string, number> = {};
  labels.mock.calls.forEach((args, index) => {
    if (args.length === 2) {
      series[args.join(":")] = set.mock.calls[index][0];
    }
  });
  return series;
}

describe("commercial receivables metrics", () => {
  beforeEach(() => {
    labels.mockClear();
    set.mockClear();
  });

  it("emits one amount series per currency and never sums currencies", () => {
    updateCommercialQueueMetrics(
      diagnostics({
        amounts: { open_amount: "100" },
        amounts_by_currency: {
          usd: amounts("100"),
          gbp: amounts("16666", "50"),
        },
      }),
    );
    expect(amountSeries()).toEqual({
      "open_amount:usd": 100,
      "overdue_amount:usd": 0,
      "fulfilled_unpaid_amount:usd": 0,
      "open_amount:gbp": 16666,
      "overdue_amount:gbp": 50,
      "fulfilled_unpaid_amount:gbp": 0,
    });
  });

  it("resets a supported currency to zero when it has no balance", () => {
    updateCommercialQueueMetrics(
      diagnostics({ amounts_by_currency: { usd: amounts("5") } }),
    );
    expect(amountSeries()["open_amount:gbp"]).toBe(0);
  });
});
