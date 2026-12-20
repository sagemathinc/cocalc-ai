/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import type { CommercialCurrency } from "@cocalc/util/commercial-orders";
import { isCommercialCurrency } from "@cocalc/util/commercial-orders";

// Payment methods offered on a commercial Stripe invoice, per invoice
// currency. "customer_balance" puts the customer's Stripe virtual bank account
// on the invoice:
//  - usd: card, US bank debit (ACH), and a US bank transfer account, which also
//    accepts international (SWIFT) wires in USD.
//  - gbp: card and a UK bank transfer account (sort code + account number).
//    No direct debit (Bacs) is offered.
// To enable another currency, add it to COMMERCIAL_CURRENCIES and here.
const FUNDING_TYPE = "bank_transfer";

type BankTransferType = "us_bank_transfer" | "gb_bank_transfer";
type PaymentMethodType = "card" | "us_bank_account" | "customer_balance";

interface CurrencyPaymentSettings {
  payment_method_types: readonly PaymentMethodType[];
  bank_transfer_type: BankTransferType;
}

const PAYMENT_SETTINGS_BY_CURRENCY: Record<
  CommercialCurrency,
  CurrencyPaymentSettings
> = {
  usd: {
    payment_method_types: ["card", "us_bank_account", "customer_balance"],
    bank_transfer_type: "us_bank_transfer",
  },
  gbp: {
    payment_method_types: ["card", "customer_balance"],
    bank_transfer_type: "gb_bank_transfer",
  },
};

// USD invoices created before bank transfer was offered have card + ACH only.
// Every invoice we create or normalize now records the settings version in
// its Stripe metadata, so only an invoice without that marker may use the
// legacy set: a current invoice that lost bank transfer is drift. There are no
// legacy invoices in any other currency.
const LEGACY_USD_PAYMENT_METHOD_TYPES = ["card", "us_bank_account"] as const;
export const PAYMENT_SETTINGS_METADATA_KEY = "commercial_payment_settings";
// The version is not currency specific: the USD settings are unchanged, and the
// settings are always checked against the invoice's own currency.
export const PAYMENT_SETTINGS_VERSION = "bank-transfer-v1";

function settingsFor(currency: string): CurrencyPaymentSettings {
  const code = `${currency ?? ""}`.trim().toLowerCase();
  if (!isCommercialCurrency(code)) {
    throw Error(`no commercial payment settings for currency ${currency}`);
  }
  return PAYMENT_SETTINGS_BY_CURRENCY[code];
}

export function commercialInvoicePaymentSettings(currency: string) {
  const settings = settingsFor(currency);
  return {
    payment_method_types: [...settings.payment_method_types],
    payment_method_options: {
      customer_balance: {
        funding_type: FUNDING_TYPE as typeof FUNDING_TYPE,
        bank_transfer: {
          type: settings.bank_transfer_type,
        },
      },
    },
  };
}

export function commercialInvoicePaymentMetadata(): Record<string, string> {
  return { [PAYMENT_SETTINGS_METADATA_KEY]: PAYMENT_SETTINGS_VERSION };
}

function sameMethods(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual)) return false;
  return (
    JSON.stringify(actual.map(String).sort()) ===
    JSON.stringify([...expected].sort())
  );
}

/**
 * True if a Stripe invoice has exactly the current payment settings for the
 * given (order) currency, and is itself in that currency.
 */
export function hasCurrentPaymentSettings(
  stripeInvoice: any,
  currency: string,
): boolean {
  if (`${stripeInvoice?.currency ?? ""}`.toLowerCase() !== currency) {
    return false;
  }
  let expected: CurrencyPaymentSettings;
  try {
    expected = settingsFor(currency);
  } catch {
    return false;
  }
  const settings = stripeInvoice?.payment_settings;
  if (
    !sameMethods(settings?.payment_method_types, expected.payment_method_types)
  ) {
    return false;
  }
  const balance = settings?.payment_method_options?.customer_balance;
  return (
    balance?.funding_type === FUNDING_TYPE &&
    balance?.bank_transfer?.type === expected.bank_transfer_type
  );
}

/** True if a Stripe invoice still has the payment settings we created it with. */
export function hasApprovedPaymentSettings(
  stripeInvoice: any,
  currency: string,
): boolean {
  if (hasCurrentPaymentSettings(stripeInvoice, currency)) return true;
  return (
    currency === "usd" &&
    `${stripeInvoice?.currency ?? ""}`.toLowerCase() === "usd" &&
    sameMethods(
      stripeInvoice?.payment_settings?.payment_method_types,
      LEGACY_USD_PAYMENT_METHOD_TYPES,
    ) &&
    stripeInvoice?.metadata?.[PAYMENT_SETTINGS_METADATA_KEY] == null
  );
}

/** Stripe rejected a reused idempotency key sent with different parameters. */
export function isStripeIdempotencyError(err: any): boolean {
  return (
    err?.type === "StripeIdempotencyError" ||
    err?.rawType === "idempotency_error"
  );
}
