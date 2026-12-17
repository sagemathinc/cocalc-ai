/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import type { CommercialCurrency } from "@cocalc/util/commercial-orders";

export const COMMERCIAL_RECEIVABLES_FLAGS = {
  visible: "commercial_receivables_visible",
  mutate: "commercial_receivables_mutations_enabled",
  stripeDraft: "commercial_receivables_stripe_drafts_enabled",
  stripeSend: "commercial_receivables_stripe_send_enabled",
  stripeQuotes: "commercial_receivables_stripe_quotes_enabled",
  stripeQuoteFinalize: "commercial_receivables_stripe_quote_finalize_enabled",
  stripeQuoteAccept: "commercial_receivables_stripe_quote_accept_enabled",
  manualSettlement: "commercial_receivables_manual_settlement_enabled",
  reconciliation: "commercial_receivables_reconciliation_enabled",
  fulfillment: "commercial_receivables_fulfillment_enabled",
} as const;

export type CommercialReceivablesCapability =
  keyof typeof COMMERCIAL_RECEIVABLES_FLAGS;

// Keep attached-bay authorization exhaustive and reviewable in one place.
export const COMMERCIAL_ACTION_CAPABILITIES = {
  list: "visible",
  listAssignees: "visible",
  get: "visible",
  events: "visible",
  // Read-only report; attached bays forward it to the seed like any other read.
  siteLicenseRevenueAnalytics: "visible",
  stripeQuotePreview: "visible",
  quotePreview: "visible",
  quoteDocument: "visible",
  downloadDocument: "visible",
  invoicePreview: "visible",
  reconcilePreview: "visible",
  fulfillmentPreview: "visible",
  diagnostics: "visible",
  createPreview: "visible",
  create: "mutate",
  update: "mutate",
  revise: "mutate",
  assign: "mutate",
  addNote: "mutate",
  approve: "mutate",
  cancel: "mutate",
  backfill: "mutate",
  updateBillingDetails: "mutate",
  stripeBillingPreview: "visible",
  syncStripeBilling: "stripeDraft",
  updateCollectionMode: "mutate",
  issueQuote: "mutate",
  voidQuote: "mutate",
  issueQuoteLink: "mutate",
  revokeQuoteLink: "mutate",
  uploadDocument: "mutate",
  voidDocument: "mutate",
  createStripeQuote: "stripeQuotes",
  finalizeStripeQuote: "stripeQuoteFinalize",
  acceptStripeQuote: "stripeQuoteAccept",
  cancelStripeQuote: "stripeQuotes",
  reconcileStripeQuote: "reconciliation",
  createInvoiceDraft: "stripeDraft",
  linkExistingInvoice: "stripeDraft",
  sendInvoice: "stripeSend",
  // Provider-aware dispatch applies the stronger Stripe/manual capability.
  voidInvoice: "visible",
  reconcileInvoice: "reconciliation",
  retryStripeEvent: "reconciliation",
  resolveProviderOperation: "reconciliation",
  recordManualPayment: "manualSettlement",
  issueManualInvoice: "manualSettlement",
  provision: "fulfillment",
  endFulfillment: "fulfillment",
  recordMembershipFulfillment: "fulfillment",
} as const satisfies Record<string, CommercialReceivablesCapability>;

export async function isCommercialReceivablesCapabilityEnabled(
  capability: CommercialReceivablesCapability,
): Promise<boolean> {
  const settings = await getServerSettings();
  return settings[COMMERCIAL_RECEIVABLES_FLAGS[capability]] === true;
}

export async function assertCommercialReceivablesCapability(
  capability: CommercialReceivablesCapability,
): Promise<void> {
  if (await isCommercialReceivablesCapabilityEnabled(capability)) return;
  throw Object.assign(
    Error(
      `commercial receivables capability '${capability}' is disabled by site settings`,
    ),
    { code: 503 },
  );
}

export async function getCommercialReceivablesCapabilities(): Promise<
  Record<CommercialReceivablesCapability, boolean>
> {
  const settings = await getServerSettings();
  return Object.fromEntries(
    Object.entries(COMMERCIAL_RECEIVABLES_FLAGS).map(([name, setting]) => [
      name,
      settings[setting] === true,
    ]),
  ) as Record<CommercialReceivablesCapability, boolean>;
}

// Rollout fence for currencies other than USD. While a currency's setting is
// off, no order may be created in it or changed to it; existing orders in that
// currency are still readable and workable. Enable only after the seed bay's
// schema sync has run and every hub and admin frontend is on a version that
// understands the currency (older code would misreport or refuse its rows).
export const COMMERCIAL_CURRENCY_FLAGS: Partial<
  Record<CommercialCurrency, "commercial_receivables_gbp_enabled">
> = {
  gbp: "commercial_receivables_gbp_enabled",
};

export async function assertCommercialCurrencyEnabled(
  currency: CommercialCurrency,
): Promise<void> {
  const setting = COMMERCIAL_CURRENCY_FLAGS[currency];
  if (setting == null) return;
  const settings = await getServerSettings();
  if (settings[setting] === true) return;
  throw Object.assign(
    Error(
      `new ${currency.toUpperCase()} commercial orders are disabled: enable the site setting '${setting}' (only after every hub and admin frontend runs a ${currency.toUpperCase()}-capable version); existing ${currency.toUpperCase()} orders are unaffected`,
    ),
    { code: 503 },
  );
}
