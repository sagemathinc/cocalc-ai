/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import {
  commercialInvoicePaymentMetadata,
  commercialInvoicePaymentSettings,
  hasApprovedPaymentSettings,
  hasCurrentPaymentSettings,
} from "./payment-settings";

function stripeInvoice(currency: string, extra: Record<string, unknown> = {}) {
  return {
    currency,
    payment_settings: commercialInvoicePaymentSettings(currency),
    metadata: commercialInvoicePaymentMetadata(),
    ...extra,
  };
}

describe("commercial invoice payment settings", () => {
  it("keeps the USD settings: card, ACH and a US bank transfer account", () => {
    expect(commercialInvoicePaymentSettings("usd")).toEqual({
      payment_method_types: ["card", "us_bank_account", "customer_balance"],
      payment_method_options: {
        customer_balance: {
          funding_type: "bank_transfer",
          bank_transfer: { type: "us_bank_transfer" },
        },
      },
    });
  });

  it("offers card and a UK bank transfer account for GBP, without ACH or Bacs", () => {
    expect(commercialInvoicePaymentSettings("gbp")).toEqual({
      payment_method_types: ["card", "customer_balance"],
      payment_method_options: {
        customer_balance: {
          funding_type: "bank_transfer",
          bank_transfer: { type: "gb_bank_transfer" },
        },
      },
    });
  });

  it("refuses currencies without a payment configuration", () => {
    expect(() => commercialInvoicePaymentSettings("eur")).toThrow(
      "no commercial payment settings for currency eur",
    );
  });

  it("checks payment settings against the invoice's own currency", () => {
    expect(hasCurrentPaymentSettings(stripeInvoice("usd"), "usd")).toBe(true);
    expect(hasCurrentPaymentSettings(stripeInvoice("gbp"), "gbp")).toBe(true);
    expect(hasApprovedPaymentSettings(stripeInvoice("gbp"), "gbp")).toBe(true);
    // USD settings on a GBP invoice (or vice versa) are drift.
    expect(
      hasCurrentPaymentSettings(
        stripeInvoice("gbp", {
          payment_settings: commercialInvoicePaymentSettings("usd"),
        }),
        "gbp",
      ),
    ).toBe(false);
    expect(
      hasCurrentPaymentSettings(
        stripeInvoice("usd", {
          payment_settings: commercialInvoicePaymentSettings("gbp"),
        }),
        "usd",
      ),
    ).toBe(false);
    // An invoice in a different currency than the order never matches.
    expect(hasCurrentPaymentSettings(stripeInvoice("gbp"), "usd")).toBe(false);
    expect(hasApprovedPaymentSettings(stripeInvoice("usd"), "gbp")).toBe(false);
  });

  it("accepts the legacy card + ACH set only for unmarked USD invoices", () => {
    const legacy = (currency: string) => ({
      currency,
      payment_settings: { payment_method_types: ["card", "us_bank_account"] },
      metadata: {},
    });
    expect(hasApprovedPaymentSettings(legacy("usd"), "usd")).toBe(true);
    expect(hasCurrentPaymentSettings(legacy("usd"), "usd")).toBe(false);
    expect(hasApprovedPaymentSettings(legacy("gbp"), "gbp")).toBe(false);
    expect(
      hasApprovedPaymentSettings(
        { ...legacy("usd"), metadata: commercialInvoicePaymentMetadata() },
        "usd",
      ),
    ).toBe(false);
  });
});
