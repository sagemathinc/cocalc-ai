/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

/** @jest-environment node */

const mockGetConn = jest.fn();
const mockDbQuery = jest.fn();
const mockCurrentStripeSite = jest.fn();
const mockGetConfiguredBayId = jest.fn();
const mockGetConfiguredClusterSeedBayId = jest.fn();
const mockGetInterBayBridge = jest.fn();
const mockEnqueueCommercialStripeEvent = jest.fn();
const mockCreateCommercialInvoiceIntent = jest.fn();
const mockGetCommercialInvoice = jest.fn();
const mockGetCommercialOrder = jest.fn();
const mockReserveCommercialProviderOperation = jest.fn();
const mockSetCommercialProviderOperationStatus = jest.fn();
const mockUpdateCommercialInvoiceProvider = jest.fn();
const mockRecordManualCommercialPayment = jest.fn();
const mockGetCommercialProviderOperationByIdempotencyKey = jest.fn();
const mockGetServerSettings = jest.fn();

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: (...args: any[]) => mockGetServerSettings(...args),
}));

jest.mock("@cocalc/server/stripe/connection", () => ({
  __esModule: true,
  default: (...args: any[]) => mockGetConn(...args),
}));

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: (...args: unknown[]) => mockDbQuery(...args) }),
}));

jest.mock("@cocalc/server/purchases/stripe/util", () => ({
  currentStripeSite: (...args: any[]) => mockCurrentStripeSite(...args),
}));

jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: (...args: any[]) => mockGetConfiguredBayId(...args),
}));

jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: (...args: any[]) =>
    mockGetConfiguredClusterSeedBayId(...args),
}));

jest.mock("@cocalc/server/inter-bay/bridge", () => ({
  getInterBayBridge: (...args: any[]) => mockGetInterBayBridge(...args),
}));

jest.mock("../reconcile", () => ({
  enqueueCommercialStripeEvent: (...args: any[]) =>
    mockEnqueueCommercialStripeEvent(...args),
}));

jest.mock("../store", () => ({
  commercialIdempotencyKey: (operation: string) => `${operation}:key`,
  createCommercialInvoiceIntent: (...args: any[]) =>
    mockCreateCommercialInvoiceIntent(...args),
  getCommercialInvoice: (...args: any[]) => mockGetCommercialInvoice(...args),
  getCommercialOrder: (...args: any[]) => mockGetCommercialOrder(...args),
  getCommercialProviderOperationByIdempotencyKey: (...args: any[]) =>
    mockGetCommercialProviderOperationByIdempotencyKey(...args),
  normalizeInvoiceRow: jest.fn(),
  recordManualCommercialPayment: (...args: any[]) =>
    mockRecordManualCommercialPayment(...args),
  reserveCommercialProviderOperation: (...args: any[]) =>
    mockReserveCommercialProviderOperation(...args),
  setCommercialProviderOperationStatus: (...args: any[]) =>
    mockSetCommercialProviderOperationStatus(...args),
  updateCommercialInvoiceProvider: (...args: any[]) =>
    mockUpdateCommercialInvoiceProvider(...args),
}));

import type {
  CommercialInvoice,
  CommercialOrder,
} from "@cocalc/util/commercial-orders";
import { runInBillingAuthorityContext } from "@cocalc/server/purchases/billing-authority/context";
import {
  acceptCommercialStripeWebhookEvent,
  createStripeCommercialInvoiceDraft,
  findUnlinkedCommercialStripeInvoices,
  findLegacyStripeInvoices,
  linkExistingStripeCommercialInvoice,
  reconcileStripeCommercialInvoice,
  recordStripeAwareCommercialManualPayment,
  sendStripeCommercialInvoice,
} from "./stripe";

const SITE = "test.cocalc.ai";
const DUE_DATE = 1790035200;

function customerFixture(changes: Record<string, unknown> = {}) {
  return {
    id: "cus_1",
    deleted: false,
    name: "Example University",
    email: "ap@example.edu",
    metadata: {
      flow: "commercial_order",
      commercial_organization_key: "example university",
      commercial_organization_name: "Example University",
      cocalc_site: SITE,
    },
    ...changes,
  };
}

function invoiceFixture(
  changes: Partial<CommercialInvoice> = {},
): CommercialInvoice {
  return {
    id: "ci_1",
    commercial_order_id: "co_1",
    provider: "stripe",
    provider_customer_id: "cus_1",
    provider_invoice_id: "in_1",
    provider_payment_intent_id: null,
    status: "creating",
    currency: "usd",
    subtotal: "3900.0000000000",
    tax: "0.0000000000",
    total: "3900.0000000000",
    amount_due: "3900.0000000000",
    amount_paid: "0.0000000000",
    due_at: "2026-09-22T00:00:00.000Z",
    hosted_invoice_url: null,
    invoice_pdf_url: null,
    sent_at: null,
    paid_at: null,
    voided_at: null,
    last_reconciled_at: null,
    reconcile_attempt_count: 0,
    last_reconcile_error: null,
    idempotency_key: "invoice-intent",
    provider_snapshot: {},
    created_at: "2026-08-23T00:00:00.000Z",
    updated_at: "2026-08-23T00:00:00.000Z",
    ...changes,
  };
}

function orderFixture(changes: Partial<CommercialOrder> = {}): CommercialOrder {
  const invoice = invoiceFixture();
  return {
    id: "co_1",
    order_number: "AR-2026-000001",
    organization_name: "Example University",
    stripe_customer_id: "cus_1",
    site_license_id: null,
    zendesk_ticket_ids: [20529],
    workflow_state: "ready_to_invoice",
    collection_mode: "stripe_invoice",
    collection_state: "not_invoiced",
    fulfillment_state: "not_provisioned",
    currency: "usd",
    agreed_subtotal: "3900.0000000000",
    agreed_total: "3900.0000000000",
    payment_terms_days: 30,
    terms_snapshot: {},
    next_action: "Send invoice",
    approved_at: "2026-08-23T00:00:00.000Z",
    approved_by_account_id: "admin-1",
    created_by_account_id: "admin-1",
    created_at: "2026-08-23T00:00:00.000Z",
    updated_at: "2026-08-23T00:00:00.000Z",
    version: 4,
    items: [
      {
        id: "item_1",
        commercial_order_id: "co_1",
        position: 0,
        description: "Campus adoption pilot",
        quantity: "1.0000000000",
        unit_amount: "3900.0000000000",
        subtotal: "3900.0000000000",
        product_kind: "site_license",
        metadata: {},
        created_at: "2026-08-23T00:00:00.000Z",
        updated_at: "2026-08-23T00:00:00.000Z",
      },
    ],
    contacts: [
      {
        id: "contact_1",
        commercial_order_id: "co_1",
        role: "billing",
        name_snapshot: "Accounts Payable",
        email_snapshot: "ap@example.edu",
        created_at: "2026-08-23T00:00:00.000Z",
        updated_at: "2026-08-23T00:00:00.000Z",
      },
    ],
    invoices: [],
    payments: [],
    ...changes,
  };
}

function stripeInvoiceFixture(changes: Record<string, unknown> = {}) {
  return {
    id: "in_1",
    object: "invoice",
    created: 1787443200,
    livemode: false,
    status: "draft",
    currency: "usd",
    customer: "cus_1",
    auto_advance: false,
    collection_method: "send_invoice",
    custom_fields: [],
    description: "Example University: AR-2026-000001",
    automatic_tax: { enabled: false },
    payment_settings: {
      payment_method_types: ["card", "us_bank_account", "customer_balance"],
      payment_method_options: {
        customer_balance: {
          funding_type: "bank_transfer",
          bank_transfer: { type: "us_bank_transfer" },
        },
      },
    },
    subtotal: 390000,
    total: 390000,
    total_taxes: [],
    amount_due: 390000,
    amount_remaining: 390000,
    amount_paid: 0,
    due_date: DUE_DATE,
    hosted_invoice_url: null,
    invoice_pdf: null,
    metadata: {
      flow: "commercial_order",
      commercial_order_id: "co_1",
      commercial_invoice_id: "ci_1",
      order_number: "AR-2026-000001",
      cocalc_site: SITE,
      commercial_payment_settings: "bank-transfer-v1",
    },
    payments: { data: [] },
    status_transitions: {},
    ...changes,
  };
}

describe("commercial Stripe invoices", () => {
  const stripe = {
    publishable_key: "pk_test_123",
    prices: { retrieve: jest.fn() },
    products: { retrieve: jest.fn() },
    customers: {
      create: jest.fn(),
      retrieve: jest.fn(),
      search: jest.fn(),
    },
    invoiceItems: {
      create: jest.fn(),
    },
    invoices: {
      create: jest.fn(),
      finalizeInvoice: jest.fn(),
      listLineItems: jest.fn(),
      list: jest.fn(),
      pay: jest.fn(),
      retrieve: jest.fn(),
      search: jest.fn(),
      sendInvoice: jest.fn(),
      update: jest.fn(),
    },
  };

  beforeEach(() => {
    jest.resetAllMocks();
    const order = orderFixture();
    const invoice = invoiceFixture();
    const stripeInvoice = stripeInvoiceFixture();
    mockGetConn.mockResolvedValue(stripe);
    mockDbQuery.mockResolvedValue({ rows: [] });
    mockCurrentStripeSite.mockResolvedValue(SITE);
    mockGetConfiguredBayId.mockReturnValue("seed-bay");
    mockGetConfiguredClusterSeedBayId.mockReturnValue("seed-bay");
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    mockCreateCommercialInvoiceIntent.mockResolvedValue({ order, invoice });
    mockReserveCommercialProviderOperation.mockResolvedValue({
      operation: { id: "op_1", status: "pending" },
    });
    mockSetCommercialProviderOperationStatus.mockResolvedValue(undefined);
    mockGetCommercialProviderOperationByIdempotencyKey.mockResolvedValue(
      undefined,
    );
    mockGetServerSettings.mockResolvedValue({});
    mockUpdateCommercialInvoiceProvider.mockResolvedValue({
      ...order,
      collection_state: "draft_invoice",
      invoices: [invoiceFixture({ status: "draft" })],
    });
    mockRecordManualCommercialPayment.mockResolvedValue({
      ...order,
      collection_state: "paid",
    });
    mockEnqueueCommercialStripeEvent.mockResolvedValue(undefined);
    stripe.customers.create.mockResolvedValue(customerFixture());
    stripe.customers.retrieve.mockResolvedValue(customerFixture());
    stripe.customers.search.mockResolvedValue({ data: [] });
    stripe.invoices.create.mockResolvedValue(stripeInvoice);
    stripe.invoiceItems.create.mockResolvedValue({ id: "ii_1" });
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoice);
    stripe.invoices.pay.mockResolvedValue(
      stripeInvoiceFixture({
        status: "paid",
        amount_due: 390000,
        amount_remaining: 0,
        amount_paid: 390000,
      }),
    );
    stripe.invoices.search.mockResolvedValue({ data: [] });
    stripe.invoices.update.mockImplementation(
      async (_id: string, changes: Record<string, unknown>) =>
        stripeInvoiceFixture(changes),
    );
    stripe.invoices.listLineItems.mockResolvedValue({
      data: [
        {
          amount: 390000,
          currency: "usd",
          description: "Campus adoption pilot",
          metadata: { commercial_order_item_id: "item_1" },
        },
      ],
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("creates a Stripe draft with stable metadata and idempotency keys", async () => {
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });

    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Customer accepted the pilot",
      source: "admin-ui",
    });

    expect(stripe.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        auto_advance: false,
        collection_method: "send_invoice",
        customer: "cus_1",
        days_until_due: 30,
        payment_settings: {
          payment_method_types: ["card", "us_bank_account", "customer_balance"],
          payment_method_options: {
            customer_balance: {
              funding_type: "bank_transfer",
              bank_transfer: { type: "us_bank_transfer" },
            },
          },
        },
        metadata: expect.objectContaining({
          flow: "commercial_order",
          commercial_order_id: "co_1",
          commercial_invoice_id: "ci_1",
          cocalc_site: SITE,
          commercial_payment_settings: "bank-transfer-v1",
        }),
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringContaining(
          ":commercial-invoice:ci_1:v1:invoice",
        ),
      }),
    );
    expect(stripe.invoices.create.mock.calls[0][0]).not.toHaveProperty(
      "due_date",
    );
    expect(stripe.invoiceItems.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 390000,
        invoice: "in_1",
        metadata: {
          commercial_order_item_id: "item_1",
          product_kind: "site_license",
        },
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringContaining(":item:item_1"),
      }),
    );
    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice_id: "ci_1",
        provider_invoice_id: "in_1",
        status: "draft",
        collection_state: "draft_invoice",
        event_type: "invoice-draft-created",
      }),
    );
    expect(mockSetCommercialProviderOperationStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "op_1", status: "succeeded" }),
    );
  });

  it("creates a GBP Stripe draft with card and UK bank transfer only", async () => {
    const gbSettings = {
      payment_method_types: ["card", "customer_balance"],
      payment_method_options: {
        customer_balance: {
          funding_type: "bank_transfer",
          bank_transfer: { type: "gb_bank_transfer" },
        },
      },
    };
    const invoice = invoiceFixture({ currency: "gbp" });
    const order = orderFixture({ currency: "gbp" });
    const stripeInvoice = stripeInvoiceFixture({
      currency: "gbp",
      payment_settings: gbSettings,
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockCreateCommercialInvoiceIntent.mockResolvedValue({ order, invoice });
    stripe.invoices.create.mockResolvedValue(stripeInvoice);
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoice);
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });

    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "UK customer accepted the GBP quote",
    });

    expect(stripe.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        currency: "gbp",
        payment_settings: gbSettings,
      }),
      expect.anything(),
    );
    expect(stripe.invoiceItems.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 390000, currency: "gbp" }),
      expect.anything(),
    );
  });

  it("uses the approved invoice memo as the Stripe draft description", async () => {
    const memo = "University PO 5874860; campus adoption pilot.";
    const order = orderFixture({
      terms_snapshot: { invoice: { memo } },
    });
    const invoice = invoiceFixture();
    const stripeInvoice = stripeInvoiceFixture({ description: memo });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockCreateCommercialInvoiceIntent.mockResolvedValue({ order, invoice });
    stripe.invoices.create.mockResolvedValue(stripeInvoice);
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoice);
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });

    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Create invoice with approved procurement memo",
    });

    expect(stripe.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({ description: memo }),
      expect.anything(),
    );
  });

  function enableReviewedTax(total = 468000) {
    const terms = {
      automatic_tax: true,
      tax_code: "txcd_10103000",
      billing_address: { country: "GB" },
    };
    const invoice = invoiceFixture({
      status: "draft",
      total: `${total / 100}`,
    });
    const order = orderFixture({
      terms_snapshot: { invoice: terms },
      agreed_total: `${total / 100}`,
      invoices: [invoice],
    });
    const provider = stripeInvoiceFixture({
      automatic_tax: { enabled: true, status: "complete" },
      total,
      amount_due: total,
      amount_remaining: total,
      total_taxes: [{ amount: total - 390000 }],
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    mockCreateCommercialInvoiceIntent.mockResolvedValue({ order, invoice });
    stripe.customers.retrieve.mockResolvedValue(
      customerFixture({ address: { country: "GB" } }),
    );
    stripe.invoices.create.mockResolvedValue(provider);
    stripe.invoices.retrieve.mockResolvedValue(provider);
    stripe.invoices.listLineItems.mockResolvedValue({
      data: [
        {
          id: "il_1",
          amount: 390000,
          currency: "usd",
          description: "Campus adoption pilot",
          metadata: { commercial_order_item_id: "item_1" },
          pricing: {
            type: "price_details",
            price_details: { price: "price_1", product: "prod_1" },
            unit_amount_decimal: "390000",
          },
        },
      ],
      has_more: false,
    });
    stripe.prices.retrieve.mockResolvedValue({
      id: "price_1",
      tax_behavior: "exclusive",
      product: { id: "prod_1", tax_code: terms.tax_code },
    });
    return { order, invoice, provider };
  }

  describe.each([390000, 468000])(
    "line tax validation with total %s",
    (total) => {
      it.each(["recover", "draft send", "finalized retry"])(
        "verifies matching tax configuration during %s",
        async (path) => {
          const { order, invoice, provider } = enableReviewedTax(total);
          if (path === "recover") {
            const creating = {
              ...invoice,
              status: "creating" as const,
              idempotency_key: "invoice-draft:key",
            };
            mockGetCommercialOrder.mockResolvedValue({
              ...order,
              invoices: [creating],
            });
            stripe.invoices.search.mockResolvedValue({ data: [provider] });
            await createStripeCommercialInvoiceDraft({
              id: "co_1",
              account_id: "admin-1",
              expected_version: 4,
              reason: "Recover reviewed invoice",
            });
            expect(stripe.invoices.create).not.toHaveBeenCalled();
            expect(stripe.invoiceItems.create).not.toHaveBeenCalled();
          } else {
            stripe.invoices.retrieve.mockResolvedValue({
              ...provider,
              status: path === "finalized retry" ? "open" : "draft",
            });
            stripe.invoices.finalizeInvoice.mockResolvedValue({
              ...provider,
              status: "open",
            });
            stripe.invoices.sendInvoice.mockResolvedValue({
              ...provider,
              status: "open",
            });
            await sendStripeCommercialInvoice({
              id: "co_1",
              account_id: "admin-1",
              expected_version: 4,
              reason: "Send reviewed invoice",
            });
            expect(stripe.invoices.sendInvoice).toHaveBeenCalledTimes(1);
          }
          expect(stripe.prices.retrieve).toHaveBeenCalledWith("price_1", {
            expand: ["product"],
          });
        },
      );

      describe.each(["recover", "draft send", "finalized retry"])(
        "%s",
        (path) => {
          it.each([
            ["changed tax code", "exclusive", "txcd_10000000"],
            ["missing tax code", "exclusive", null],
            ["inclusive price", "inclusive", "txcd_10103000"],
            ["unspecified behavior", "unspecified", "txcd_10103000"],
          ])(
            "blocks %s even when totals are unchanged",
            async (_label, behavior, code) => {
              const { order, invoice, provider } = enableReviewedTax(total);
              stripe.prices.retrieve.mockResolvedValue({
                id: "price_1",
                tax_behavior: behavior,
                product: { id: "prod_1", tax_code: code },
              });
              let action: Promise<unknown>;
              if (path === "recover") {
                mockGetCommercialOrder.mockResolvedValue({
                  ...order,
                  invoices: [
                    {
                      ...invoice,
                      status: "creating",
                      idempotency_key: "invoice-draft:key",
                    },
                  ],
                });
                stripe.invoices.search.mockResolvedValue({ data: [provider] });
                action = createStripeCommercialInvoiceDraft({
                  id: "co_1",
                  account_id: "admin-1",
                  expected_version: 4,
                  reason: "Recover reviewed invoice",
                });
              } else {
                stripe.invoices.retrieve.mockResolvedValue({
                  ...provider,
                  status: path === "finalized retry" ? "open" : "draft",
                });
                action = sendStripeCommercialInvoice({
                  id: "co_1",
                  account_id: "admin-1",
                  expected_version: 4,
                  reason: "Send reviewed invoice",
                });
              }
              await expect(action).rejects.toThrow("line tax settings");
              expect(stripe.invoiceItems.create).not.toHaveBeenCalled();
              expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
              expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
              expect(
                mockUpdateCommercialInvoiceProvider,
              ).not.toHaveBeenCalled();
            },
          );
        },
      );
    },
  );

  it.each(["txcd_10103000", "txcd_10000000"])(
    "checks quote-derived finalized invoices against reviewed tax code %s",
    async (taxCode) => {
      const { provider } = enableReviewedTax(390000);
      const accepted = {
        ...provider,
        status: "open",
        metadata: {
          ...provider.metadata,
          accepted_commercial_quote_id: "cq_1",
        },
      };
      stripe.invoices.retrieve.mockResolvedValue(accepted);
      stripe.invoices.sendInvoice.mockResolvedValue(accepted);
      stripe.prices.retrieve.mockResolvedValue({
        id: "price_1",
        tax_behavior: "exclusive",
        product: { id: "prod_1", tax_code: taxCode },
      });
      const send = sendStripeCommercialInvoice({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Send accepted quote invoice",
      });
      if (taxCode === "txcd_10103000") {
        await send;
        expect(stripe.invoices.sendInvoice).toHaveBeenCalledTimes(1);
      } else {
        await expect(send).rejects.toThrow("line tax settings");
        expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
      }
      expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
    },
  );

  it("rechecks line tax configuration after finalization without a total change", async () => {
    const { provider } = enableReviewedTax(390000);
    stripe.prices.retrieve.mockResolvedValueOnce({
      id: "price_1",
      tax_behavior: "exclusive",
      product: { id: "prod_1", tax_code: "txcd_10103000" },
    });
    stripe.prices.retrieve.mockResolvedValue({
      id: "price_1",
      tax_behavior: "exclusive",
      product: { id: "prod_1", tax_code: null },
    });
    stripe.invoices.finalizeInvoice.mockResolvedValue({
      ...provider,
      status: "open",
    });
    await expect(
      sendStripeCommercialInvoice({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Send reviewed invoice",
      }),
    ).rejects.toThrow("line tax settings");
    expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledTimes(1);
    expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
  });

  it("creates automatic-tax invoices with explicit exclusive line tax settings", async () => {
    const { order, invoice } = enableReviewedTax();
    mockGetCommercialOrder.mockResolvedValue({ ...order, invoices: [] });
    mockCreateCommercialInvoiceIntent.mockResolvedValue({
      order: { ...order, invoices: [] },
      invoice: { ...invoice, status: "creating" },
    });
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });
    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Reviewed automatic tax",
    });
    expect(stripe.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({ automatic_tax: { enabled: true } }),
      expect.anything(),
    );
    expect(stripe.invoiceItems.create).toHaveBeenCalledWith(
      expect.objectContaining({
        tax_behavior: "exclusive",
        tax_code: "txcd_10103000",
        amount: 390000,
      }),
      expect.anything(),
    );
    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        tax: "780.0000000000",
        total: "4680.0000000000",
        provider_snapshot: expect.objectContaining({
          automatic_tax: { enabled: true, status: "complete" },
        }),
      }),
    );
  });

  it.each([390000, 468000])(
    "sends a reviewed complete calculation totaling %s cents",
    async (total) => {
      const { provider } = enableReviewedTax(total);
      stripe.invoices.finalizeInvoice.mockResolvedValue({
        ...provider,
        status: "open",
      });
      stripe.invoices.sendInvoice.mockResolvedValue({
        ...provider,
        status: "open",
      });
      await sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Reviewed automatic tax",
      });
      expect(stripe.invoices.sendInvoice).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["requires_location_inputs", "failed", null])(
    "does not finalize or send incomplete tax: %s",
    async (status) => {
      const { provider } = enableReviewedTax();
      stripe.invoices.retrieve.mockResolvedValue({
        ...provider,
        automatic_tax: { enabled: true, status },
      });
      await expect(
        sendStripeCommercialInvoice({
          id: "co_1",
          commercial_invoice_id: "ci_1",
          account_id: "admin-1",
          expected_version: 4,
          reason: "Reviewed automatic tax",
        }),
      ).rejects.toThrow("not complete");
      expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
      expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
    },
  );

  it("does not send when tax changes during finalization", async () => {
    const { provider } = enableReviewedTax();
    stripe.invoices.finalizeInvoice.mockResolvedValue({
      ...provider,
      status: "open",
      total: 470000,
    });
    await expect(
      sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Reviewed automatic tax",
      }),
    ).rejects.toThrow();
    expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
  });

  it("rechecks line subtotals on a finalized invoice retry", async () => {
    const { provider } = enableReviewedTax();
    stripe.invoices.retrieve.mockResolvedValue({
      ...provider,
      status: "open",
      subtotal: 389999,
    });
    await expect(
      sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Retry reviewed invoice",
      }),
    ).rejects.toThrow("total");
    expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
  });

  it("reports only unlinked invoices from the exact commercial Stripe flow", async () => {
    stripe.invoices.search.mockResolvedValue({
      data: [
        stripeInvoiceFixture({ id: "in_linked", created: 1787529600 }),
        stripeInvoiceFixture({ id: "in_unlinked", created: 1787529700 }),
      ],
      has_more: false,
    });
    mockDbQuery.mockResolvedValue({
      rows: [{ provider_invoice_id: "in_linked" }],
    });

    await expect(findUnlinkedCommercialStripeInvoices()).resolves.toEqual({
      invoices: [
        expect.objectContaining({
          provider_invoice_id: "in_unlinked",
          status: "draft",
          currency: "usd",
          amount_due: "3900.0000000000",
          commercial_order_id: "co_1",
          commercial_invoice_id: "ci_1",
          order_number: "AR-2026-000001",
        }),
      ],
      truncated: false,
    });
    expect(stripe.invoices.search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.stringContaining("metadata['flow']:'commercial_order'"),
        limit: 100,
      }),
    );
  });

  it("reports remaining rather than original amounts for partially paid invoices", async () => {
    stripe.invoices.search.mockResolvedValue({
      data: [
        stripeInvoiceFixture({ amount_due: 390000, amount_remaining: 10000 }),
      ],
      has_more: false,
    });
    const result = await findUnlinkedCommercialStripeInvoices();
    expect(result.invoices[0].amount_due).toBe("100.0000000000");
  });

  it("discovers legacy invoices without metadata, keeping currency minor units and site scope explicit", async () => {
    stripe.invoices.list.mockResolvedValue({
      data: [
        stripeInvoiceFixture({ id: "in_linked" }),
        stripeInvoiceFixture({
          id: "in_legacy",
          metadata: {},
          currency: "jpy",
          amount_remaining: 1234,
          number: "EXAMPLE-1",
          customer_name: "Example",
        }),
        stripeInvoiceFixture({
          id: "in_other",
          metadata: { cocalc_site: "other.example" },
        }),
      ],
      has_more: false,
    });
    mockDbQuery.mockResolvedValue({
      rows: [{ provider_invoice_id: "in_linked" }],
    });
    const result = await findLegacyStripeInvoices();
    expect(result).toEqual(
      expect.objectContaining({
        scope: "stripe_account_open_send_invoice",
        scanned: 3,
        has_more: false,
        invoices: [
          expect.objectContaining({
            provider_invoice_id: "in_legacy",
            currency: "jpy",
            amount_remaining_minor: "1234",
            invoice_number: "EXAMPLE-1",
            site_match: "unknown",
          }),
          expect.objectContaining({
            provider_invoice_id: "in_other",
            site_match: "other",
          }),
        ],
      }),
    );
    expect(stripe.invoices.list).toHaveBeenCalledWith({
      status: "open",
      collection_method: "send_invoice",
      limit: 100,
    });
    expect(stripe.invoices.search).not.toHaveBeenCalled();
    expect(stripe.invoices.update).not.toHaveBeenCalled();
    expect(mockDbQuery.mock.calls.every(([sql]) => /^SELECT/.test(sql))).toBe(
      true,
    );
  });

  it("returns a continuation even when the entire scanned page is already linked", async () => {
    stripe.invoices.list
      .mockResolvedValueOnce({
        data: [stripeInvoiceFixture({ id: "in_first" })],
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [stripeInvoiceFixture({ id: "in_second" })],
        has_more: false,
      });
    mockDbQuery.mockResolvedValue({
      rows: [{ provider_invoice_id: "in_first" }],
    });
    expect(await findLegacyStripeInvoices({ limit: 1 })).toEqual({
      scope: "stripe_account_open_send_invoice",
      scanned: 1,
      invoices: [],
      has_more: true,
      next_cursor: "in_first",
    });
    const next = await findLegacyStripeInvoices({
      limit: 1,
      cursor: "in_first",
    });
    expect(next.has_more).toBe(false);
    expect(next.invoices[0].provider_invoice_id).toBe("in_second");
    expect(stripe.invoices.list).toHaveBeenLastCalledWith({
      status: "open",
      collection_method: "send_invoice",
      limit: 1,
      starting_after: "in_first",
    });
  });

  it("paginates within the bounded scan and rejects broken pagination", async () => {
    stripe.invoices.list
      .mockResolvedValueOnce({
        data: Array.from({ length: 100 }, (_, n) =>
          stripeInvoiceFixture({ id: `in_${n}` }),
        ),
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [stripeInvoiceFixture({ id: "in_last" })],
        has_more: false,
      });
    expect((await findLegacyStripeInvoices({ limit: 101 })).scanned).toBe(101);
    expect(stripe.invoices.list).toHaveBeenLastCalledWith({
      status: "open",
      collection_method: "send_invoice",
      starting_after: "in_99",
      limit: 1,
    });
    stripe.invoices.list.mockResolvedValue({ data: [], has_more: true });
    await expect(findLegacyStripeInvoices()).rejects.toThrow(
      "invalid legacy invoice page",
    );
  });

  it.each([0, 501, 1.5, NaN])(
    "rejects invalid legacy scan limit %s",
    async (limit) => {
      await expect(findLegacyStripeInvoices({ limit })).rejects.toThrow(
        "legacy invoice limit",
      );
      expect(stripe.invoices.list).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid legacy cursors and live/test mode mismatches", async () => {
    await expect(findLegacyStripeInvoices({ cursor: "bad" })).rejects.toThrow(
      "cursor",
    );
    stripe.invoices.list.mockResolvedValue({
      data: [stripeInvoiceFixture({ livemode: true })],
      has_more: false,
    });
    await expect(findLegacyStripeInvoices()).rejects.toThrow();
  });

  it("fails closed when Stripe draft metadata does not identify the internal invoice", async () => {
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({
        metadata: {
          flow: "commercial_order",
          commercial_order_id: "co_other",
          commercial_invoice_id: "ci_1",
          cocalc_site: SITE,
        },
      }),
    );

    await expect(
      createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Customer accepted the pilot",
      }),
    ).rejects.toThrow("metadata does not match");

    expect(mockUpdateCommercialInvoiceProvider).not.toHaveBeenCalled();
    expect(mockSetCommercialProviderOperationStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "op_1", status: "indeterminate" }),
    );
  });

  it("fails closed when multiple Stripe invoices claim the same internal invoice", async () => {
    stripe.invoices.search.mockResolvedValue({
      data: [stripeInvoiceFixture(), stripeInvoiceFixture({ id: "in_2" })],
    });

    await expect(
      createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Customer accepted the pilot",
      }),
    ).rejects.toThrow("multiple Stripe invoices reference ci_1");

    expect(stripe.invoices.create).not.toHaveBeenCalled();
    expect(mockUpdateCommercialInvoiceProvider).not.toHaveBeenCalled();
  });

  it("recovers a creating invoice after a timeout without creating another Stripe invoice", async () => {
    const creating = invoiceFixture({
      idempotency_key: "invoice-draft:key",
      provider_customer_id: null,
      provider_invoice_id: null,
    });
    const items = [
      {
        ...orderFixture().items[0],
        id: "item_1",
        description: "Pilot phase one",
        unit_amount: "1000.0000000000",
        subtotal: "1000.0000000000",
      },
      {
        ...orderFixture().items[0],
        id: "item_2",
        position: 1,
        description: "Pilot phase two",
        unit_amount: "2900.0000000000",
        subtotal: "2900.0000000000",
      },
    ];
    const order = orderFixture({
      collection_state: "draft_invoice",
      invoices: [creating],
      items,
    });
    const partial = stripeInvoiceFixture({
      subtotal: 100000,
      total: 100000,
      amount_due: 100000,
      amount_remaining: 100000,
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    stripe.invoices.search.mockResolvedValue({ data: [partial] });
    stripe.invoices.listLineItems.mockResolvedValueOnce({
      data: [
        {
          id: "il_1",
          amount: 100000,
          currency: "usd",
          description: "Pilot phase one",
          metadata: { commercial_order_item_id: "item_1" },
        },
      ],
    });
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoiceFixture());

    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Retry invoice creation after Stripe timed out",
    });

    expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
    expect(stripe.invoices.create).not.toHaveBeenCalled();
    expect(stripe.invoiceItems.create).toHaveBeenCalledTimes(1);
    expect(stripe.invoiceItems.create).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice: "in_1",
        amount: 290000,
        description: "Pilot phase two",
        metadata: expect.objectContaining({
          commercial_order_item_id: "item_2",
        }),
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringContaining(":item:item_2"),
      }),
    );
    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalled();
  });

  it("does not reuse a stale timestamp when retrying a zero-day invoice", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-01T12:00:00.000Z") });
    const creating = invoiceFixture({
      idempotency_key: "invoice-draft:key",
      provider_customer_id: null,
      provider_invoice_id: null,
      due_at: "2026-09-30T12:00:00.000Z",
    });
    const order = orderFixture({
      payment_terms_days: 0,
      collection_state: "draft_invoice",
      invoices: [creating],
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    stripe.invoices.search.mockResolvedValue({ data: [] });
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });

    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Retry due-on-receipt invoice after provider rejection",
    });

    expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
    expect(stripe.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "cus_1",
        collection_method: "send_invoice",
        days_until_due: 0,
      }),
      expect.anything(),
    );
    expect(stripe.invoices.create.mock.calls[0][0]).not.toHaveProperty(
      "due_date",
    );
  });

  it("returns the prior result when a completed draft command is replayed", async () => {
    const invoice = invoiceFixture({
      status: "draft",
      idempotency_key: "invoice-draft:key",
    });
    const order = orderFixture({
      collection_state: "draft_invoice",
      invoices: [invoice],
    });
    mockGetCommercialOrder.mockResolvedValue(order);

    await expect(
      createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Customer accepted the pilot",
      }),
    ).resolves.toBe(order);

    expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
    expect(stripe.invoices.search).not.toHaveBeenCalled();
    expect(stripe.invoices.create).not.toHaveBeenCalled();
  });

  it("links only an invoice explicitly prepared for the exact commercial order", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-01T00:00:00.000Z") });
    const prepared = stripeInvoiceFixture({
      metadata: {
        flow: "commercial_order",
        commercial_order_id: "co_1",
        order_number: "AR-2026-000001",
        cocalc_site: SITE,
      },
    });
    stripe.invoices.retrieve
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce(stripeInvoiceFixture());

    await linkExistingStripeCommercialInvoice({
      id: "co_1",
      provider_invoice_id: "in_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Link the reviewed institutional invoice",
    });

    expect(mockCreateCommercialInvoiceIntent).toHaveBeenCalledTimes(1);
    expect(stripe.invoices.update).toHaveBeenCalledWith(
      "in_1",
      expect.objectContaining({
        metadata: expect.objectContaining({
          flow: "commercial_order",
          commercial_order_id: "co_1",
          commercial_invoice_id: "ci_1",
          order_number: "AR-2026-000001",
          cocalc_site: SITE,
          commercial_payment_settings: "bank-transfer-v1",
        }),
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringContaining(":metadata:bank-transfer-v1"),
      }),
    );
    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: "existing-invoice-linked" }),
    );

    // Once linked with the current settings, losing bank transfer is drift.
    const linkedMetadata = stripe.invoices.update.mock.calls[0][1].metadata;
    const linked = invoiceFixture({ status: "draft" });
    mockGetCommercialOrder.mockResolvedValue(
      orderFixture({ invoices: [linked] }),
    );
    mockGetCommercialInvoice.mockResolvedValue(linked);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({
        metadata: linkedMetadata,
        payment_settings: { payment_method_types: ["card", "us_bank_account"] },
      }),
    );
    await expect(
      sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Send linked invoice",
      }),
    ).rejects.toThrow("payment settings");
    expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
  });

  it("links a card + ACH invoice as legacy, without the settings marker", async () => {
    jest.useFakeTimers({ now: new Date("2026-10-01T00:00:00.000Z") });
    const prepared = stripeInvoiceFixture({
      payment_settings: { payment_method_types: ["card", "us_bank_account"] },
      metadata: {
        flow: "commercial_order",
        commercial_order_id: "co_1",
        order_number: "AR-2026-000001",
        cocalc_site: SITE,
      },
    });
    const { commercial_payment_settings: _marker, ...linkedMetadata } =
      stripeInvoiceFixture().metadata;
    stripe.invoices.retrieve
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce(
        stripeInvoiceFixture({
          payment_settings: prepared.payment_settings,
          metadata: linkedMetadata,
        }),
      );

    await linkExistingStripeCommercialInvoice({
      id: "co_1",
      provider_invoice_id: "in_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Link the reviewed institutional invoice",
    });

    const metadata = stripe.invoices.update.mock.calls[0][1].metadata;
    expect(metadata.commercial_invoice_id).toBe("ci_1");
    expect(metadata).not.toHaveProperty("commercial_payment_settings");
  });

  it("recovers rather than duplicates when an older create used the same key", async () => {
    stripe.invoices.create.mockRejectedValue(
      Object.assign(
        Error(
          "Keys for idempotent requests can only be used with the same parameters",
        ),
        {
          type: "StripeIdempotencyError",
          rawType: "idempotency_error",
        },
      ),
    );

    await expect(
      createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Retry invoice creation after deploy",
      }),
    ).rejects.toThrow("retry in a minute to recover it");
    expect(stripe.invoices.create).toHaveBeenCalledTimes(1);
    expect(stripe.invoiceItems.create).not.toHaveBeenCalled();
    expect(mockSetCommercialProviderOperationStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "indeterminate" }),
    );
  });

  it("rejects an ordinary Stripe invoice before creating a local intent", async () => {
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({
        metadata: {
          purchase_id: "purchase_1",
          cocalc_site: SITE,
        },
      }),
    );

    await expect(
      linkExistingStripeCommercialInvoice({
        id: "co_1",
        provider_invoice_id: "in_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Link the reviewed institutional invoice",
      }),
    ).rejects.toThrow("explicitly prepared for this commercial order");

    expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
    expect(mockReserveCommercialProviderOperation).not.toHaveBeenCalled();
  });

  it("rejects a prepared invoice with unsafe delivery settings", async () => {
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({
        auto_advance: true,
        metadata: {
          flow: "commercial_order",
          commercial_order_id: "co_1",
          order_number: "AR-2026-000001",
          cocalc_site: SITE,
        },
      }),
    );

    await expect(
      linkExistingStripeCommercialInvoice({
        id: "co_1",
        provider_invoice_id: "in_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Link the reviewed institutional invoice",
      }),
    ).rejects.toThrow("auto_advance");

    expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
  });

  it.each([
    [
      "customer",
      stripeInvoiceFixture({
        customer: "cus_other",
        metadata: {
          flow: "commercial_order",
          commercial_order_id: "co_1",
          order_number: "AR-2026-000001",
          cocalc_site: SITE,
        },
      }),
      "customer does not match",
    ],
    [
      "line items",
      stripeInvoiceFixture({
        metadata: {
          flow: "commercial_order",
          commercial_order_id: "co_1",
          order_number: "AR-2026-000001",
          cocalc_site: SITE,
        },
      }),
      "line items no longer match",
    ],
  ])(
    "rejects a prepared invoice with mismatched %s before creating a local intent",
    async (kind, prepared, expectedError) => {
      if (kind === "line items") {
        stripe.invoices.listLineItems.mockResolvedValue({
          data: [
            {
              amount: 390001,
              currency: "usd",
              description: "Campus adoption pilot",
              metadata: { commercial_order_item_id: "item_1" },
            },
          ],
        });
      }
      stripe.invoices.retrieve.mockResolvedValue(prepared);

      await expect(
        linkExistingStripeCommercialInvoice({
          id: "co_1",
          provider_invoice_id: "in_1",
          account_id: "admin-1",
          expected_version: 4,
          reason: "Link the reviewed institutional invoice",
        }),
      ).rejects.toThrow(expectedError as string);

      expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
    },
  );

  it("replays a creating link intent without rejecting its active invoice", async () => {
    const creating = invoiceFixture({ idempotency_key: "invoice-link:key" });
    const order = orderFixture({
      collection_state: "draft_invoice",
      invoices: [creating],
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoiceFixture());

    await linkExistingStripeCommercialInvoice({
      id: "co_1",
      provider_invoice_id: "in_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Retry the reviewed invoice link",
    });

    expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
    expect(mockReserveCommercialProviderOperation).toHaveBeenCalledTimes(1);
  });

  it("rejects a reused Stripe customer with stale billing details", async () => {
    stripe.customers.retrieve.mockResolvedValue(
      customerFixture({ email: "former-contact@example.edu" }),
    );

    await expect(
      createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Customer accepted the pilot",
      }),
    ).rejects.toThrow("email does not match");

    expect(stripe.invoices.create).not.toHaveBeenCalled();
  });

  it("reuses one exact organization customer instead of creating a duplicate", async () => {
    const invoice = invoiceFixture({
      provider_customer_id: null,
      provider_invoice_id: null,
    });
    const order = orderFixture({ stripe_customer_id: null });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockCreateCommercialInvoiceIntent.mockResolvedValue({ order, invoice });
    stripe.customers.search.mockResolvedValue({ data: [customerFixture()] });
    stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });

    await createStripeCommercialInvoiceDraft({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Customer accepted the pilot",
    });

    expect(stripe.customers.search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.stringContaining(
          "commercial_organization_key']:'example university'",
        ),
      }),
    );
    expect(stripe.customers.create).not.toHaveBeenCalled();
    expect(stripe.invoices.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_1" }),
      expect.anything(),
    );
  });

  it("finalizes and sends only a draft that still matches the approved order", async () => {
    const invoice = invoiceFixture({ status: "draft" });
    const order = orderFixture({ invoices: [invoice] });
    const finalized = stripeInvoiceFixture({
      status: "open",
      hosted_invoice_url: null,
    });
    const sent = stripeInvoiceFixture({
      status: "open",
      hosted_invoice_url: "https://invoice.test/in_1",
      status_transitions: { finalized_at: 1787529600 },
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoiceFixture());
    stripe.invoices.finalizeInvoice.mockResolvedValue(finalized);
    stripe.invoices.sendInvoice.mockResolvedValue(sent);

    await sendStripeCommercialInvoice({
      id: "co_1",
      commercial_invoice_id: "ci_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Send approved invoice",
    });

    expect(stripe.invoices.listLineItems).toHaveBeenCalledWith("in_1", {
      limit: 100,
    });
    expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledWith(
      "in_1",
      expect.objectContaining({ auto_advance: false }),
      expect.objectContaining({ idempotencyKey: "invoice-send:key:finalize" }),
    );
    expect(stripe.invoices.sendInvoice).toHaveBeenCalledWith(
      "in_1",
      expect.anything(),
      expect.objectContaining({ idempotencyKey: "invoice-send:key:send" }),
    );
    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "open",
        hosted_invoice_url: "https://invoice.test/in_1",
        event_type: "invoice-sent",
      }),
    );
  });

  it("still finalizes a draft created before bank transfer was offered", async () => {
    // No settings marker: created by the code before bank transfer.
    const { commercial_payment_settings: _marker, ...legacyMetadata } =
      stripeInvoiceFixture().metadata;
    const legacy = {
      payment_settings: { payment_method_types: ["us_bank_account", "card"] },
      metadata: legacyMetadata,
    };
    const invoice = invoiceFixture({ status: "draft" });
    mockGetCommercialOrder.mockResolvedValue(
      orderFixture({ invoices: [invoice] }),
    );
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(stripeInvoiceFixture(legacy));
    stripe.invoices.finalizeInvoice.mockResolvedValue(
      stripeInvoiceFixture({ ...legacy, status: "open" }),
    );
    stripe.invoices.sendInvoice.mockResolvedValue(
      stripeInvoiceFixture({
        ...legacy,
        status: "open",
        hosted_invoice_url: "https://invoice.test/in_1",
      }),
    );

    await sendStripeCommercialInvoice({
      id: "co_1",
      commercial_invoice_id: "ci_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Send approved invoice",
    });

    expect(stripe.invoices.sendInvoice).toHaveBeenCalled();
  });

  it("finalizes an invoice whose description is the approved invoice memo", async () => {
    const memo = "University PO 5874860; campus adoption pilot.";
    const invoice = invoiceFixture({ status: "draft" });
    const order = orderFixture({
      invoices: [invoice],
      terms_snapshot: { invoice: { memo } },
    });
    const draft = stripeInvoiceFixture({ description: memo });
    const finalized = stripeInvoiceFixture({
      description: memo,
      status: "open",
    });
    const sent = stripeInvoiceFixture({
      description: memo,
      status: "open",
      hosted_invoice_url: "https://invoice.test/in_1",
      status_transitions: { finalized_at: 1787529600 },
    });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(draft);
    stripe.invoices.finalizeInvoice.mockResolvedValue(finalized);
    stripe.invoices.sendInvoice.mockResolvedValue(sent);

    await sendStripeCommercialInvoice({
      id: "co_1",
      commercial_invoice_id: "ci_1",
      account_id: "admin-1",
      expected_version: 4,
      reason: "Send approved invoice with procurement memo",
    });

    expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledWith(
      "in_1",
      expect.objectContaining({ auto_advance: false }),
      expect.anything(),
    );
    expect(stripe.invoices.sendInvoice).toHaveBeenCalled();
  });

  it("rejects finalization when the Stripe recipient no longer matches", async () => {
    const invoice = invoiceFixture({ status: "draft" });
    const order = orderFixture({ invoices: [invoice] });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.customers.retrieve.mockResolvedValue(
      customerFixture({ name: "Different University" }),
    );

    await expect(
      sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Send approved invoice",
      }),
    ).rejects.toThrow("name does not match");

    expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
    expect(stripe.invoices.sendInvoice).not.toHaveBeenCalled();
  });

  it("rejects finalization when Stripe delivery settings have drifted", async () => {
    const invoice = invoiceFixture({ status: "draft" });
    const order = orderFixture({ invoices: [invoice] });
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({ collection_method: "charge_automatically" }),
    );

    await expect(
      sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Send approved invoice",
      }),
    ).rejects.toThrow("collection method");

    expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
  });

  it.each([
    ["automatic advancement", { auto_advance: true }, "auto_advance"],
    ["due date", { due_date: DUE_DATE + 86_400 }, "due terms"],
    [
      "custom reference",
      { custom_fields: [{ name: "PO number", value: "wrong" }] },
      "custom fields",
    ],
    ["description", { description: "Wrong invoice" }, "description"],
    [
      "order metadata",
      {
        metadata: {
          ...stripeInvoiceFixture().metadata,
          order_number: "AR-OTHER",
        },
      },
      "order reference",
    ],
    ["tax", { automatic_tax: { enabled: true } }, "tax configuration"],
    [
      "payment methods",
      { payment_settings: { payment_method_types: ["card"] } },
      "payment settings",
    ],
    [
      "legacy methods on a current invoice",
      {
        payment_settings: {
          payment_method_types: ["card", "us_bank_account"],
        },
      },
      "payment settings",
    ],
    [
      "bank transfer options",
      {
        payment_settings: {
          payment_method_types: ["card", "us_bank_account", "customer_balance"],
        },
      },
      "payment settings",
    ],
    [
      "bank transfer type",
      {
        payment_settings: {
          payment_method_types: ["card", "us_bank_account", "customer_balance"],
          payment_method_options: {
            customer_balance: {
              funding_type: "bank_transfer",
              bank_transfer: { type: "eu_bank_transfer" },
            },
          },
        },
      },
      "payment settings",
    ],
    [
      "bank transfer without ACH",
      {
        payment_settings: {
          payment_method_types: ["card", "customer_balance"],
        },
      },
      "payment settings",
    ],
  ])(
    "rejects finalization when the Stripe %s setting has drifted",
    async (_label, changes, expectedError) => {
      const invoice = invoiceFixture({ status: "draft" });
      const order = orderFixture({ invoices: [invoice] });
      mockGetCommercialOrder.mockResolvedValue(order);
      mockGetCommercialInvoice.mockResolvedValue(invoice);
      stripe.invoices.retrieve.mockResolvedValue(
        stripeInvoiceFixture(changes as Record<string, unknown>),
      );

      await expect(
        sendStripeCommercialInvoice({
          id: "co_1",
          commercial_invoice_id: "ci_1",
          account_id: "admin-1",
          expected_version: 4,
          reason: "Send approved invoice",
        }),
      ).rejects.toThrow(expectedError as string);

      expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
    },
  );

  describe("seller UK VAT number on GBP invoices", () => {
    const VAT = "GB 123 4567 89";
    const vatField = { name: "UK VAT reg. no.", value: VAT };
    const gbSettings = {
      payment_method_types: ["card", "customer_balance"],
      payment_method_options: {
        customer_balance: {
          funding_type: "bank_transfer",
          bank_transfer: { type: "gb_bank_transfer" },
        },
      },
    };
    const gbpLines = {
      data: [
        {
          amount: 390000,
          currency: "gbp",
          description: "Campus adoption pilot",
          metadata: { commercial_order_item_id: "item_1" },
        },
      ],
    };

    function gbpStripeInvoice(changes: Record<string, unknown> = {}) {
      const { metadata, ...rest } = changes;
      return stripeInvoiceFixture({
        currency: "gbp",
        payment_settings: gbSettings,
        ...rest,
        metadata: {
          ...stripeInvoiceFixture().metadata,
          ...(metadata as Record<string, string> | undefined),
        },
      });
    }

    // replay: a retry of the same command finds its "creating" invoice
    function setupGbpCreate({ replay = false } = {}) {
      const invoice = invoiceFixture({
        currency: "gbp",
        ...(replay ? { idempotency_key: "invoice-draft:key" } : {}),
      });
      const order = orderFixture({
        currency: "gbp",
        ...(replay ? { invoices: [invoice] } : {}),
      });
      mockGetCommercialOrder.mockResolvedValue(order);
      mockCreateCommercialInvoiceIntent.mockResolvedValue({ order, invoice });
      stripe.invoices.create.mockResolvedValue(gbpStripeInvoice());
      stripe.invoices.retrieve.mockResolvedValue(gbpStripeInvoice());
      stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });
    }

    function setupGbpSend(stripeInvoice: any, finalized?: any) {
      const invoice = invoiceFixture({ status: "draft", currency: "gbp" });
      mockGetCommercialOrder.mockResolvedValue(
        orderFixture({ currency: "gbp", invoices: [invoice] }),
      );
      mockGetCommercialInvoice.mockResolvedValue(invoice);
      stripe.invoices.retrieve.mockResolvedValue(stripeInvoice);
      stripe.invoices.listLineItems.mockResolvedValue(gbpLines);
      const open = finalized ?? { ...stripeInvoice, status: "open" };
      stripe.invoices.finalizeInvoice.mockResolvedValue(open);
      stripe.invoices.sendInvoice.mockResolvedValue({
        ...open,
        hosted_invoice_url: "https://invoice.test/in_1",
      });
    }

    const send = () =>
      sendStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Send approved invoice",
      });

    const createDraft = () =>
      createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "UK customer accepted the GBP quote",
      });

    it("adds the number and records it on a direct GBP draft", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: VAT,
      });
      setupGbpCreate();

      await createDraft();

      expect(mockReserveCommercialProviderOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "create-invoice",
          request: {
            order_version: 4,
            invoice_id: "ci_1",
            supplier_uk_vat_number: VAT,
          },
        }),
      );
      expect(stripe.invoices.create).toHaveBeenCalledWith(
        expect.objectContaining({
          currency: "gbp",
          custom_fields: [vatField],
          metadata: expect.objectContaining({
            commercial_supplier_uk_vat: VAT,
          }),
        }),
        expect.objectContaining({
          idempotencyKey: expect.stringMatching(/:v1:invoice$/),
        }),
      );
    });

    it("records explicit absence on a GBP draft when the number is not set", async () => {
      setupGbpCreate();

      await createDraft();

      expect(stripe.invoices.create.mock.calls[0][0].custom_fields).toEqual([]);
      expect(stripe.invoices.create.mock.calls[0][0].metadata).toMatchObject({
        commercial_supplier_uk_vat: "none",
      });
      expect(
        mockReserveCommercialProviderOperation.mock.calls[0][0].request,
      ).toMatchObject({ supplier_uk_vat_number: "" });
    });

    it.each([
      ["a changed", "GB 987 6543 21"],
      ["an invalid", "not a VAT number"],
    ])(
      "replays a lost create with the captured number, not %s setting",
      async (_label, setting) => {
        mockGetServerSettings.mockResolvedValue({
          commercial_receivables_uk_vat_number: setting,
        });
        mockGetCommercialProviderOperationByIdempotencyKey.mockResolvedValue({
          status: "indeterminate",
          request: {
            order_version: 4,
            invoice_id: "ci_1",
            supplier_uk_vat_number: VAT,
          },
        });
        setupGbpCreate({ replay: true });

        await createDraft();

        expect(
          mockGetCommercialProviderOperationByIdempotencyKey,
        ).toHaveBeenCalledWith(
          expect.stringMatching(
            /:commercial-invoice:ci_1:v1:operation:create$/,
          ),
        );
        expect(mockGetServerSettings).not.toHaveBeenCalled();
        expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
        expect(
          mockReserveCommercialProviderOperation.mock.calls[0][0].request,
        ).toEqual({
          order_version: 4,
          invoice_id: "ci_1",
          supplier_uk_vat_number: VAT,
        });
        expect(stripe.invoices.create.mock.calls[0][0]).toMatchObject({
          custom_fields: [vatField],
          metadata: { commercial_supplier_uk_vat: VAT },
        });
      },
    );

    it("refuses a fresh GBP draft before writing an invoice intent while the setting is invalid", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: "not a VAT number",
      });
      setupGbpCreate();

      await expect(createDraft()).rejects.toThrow(
        "the UK VAT registration number site setting is not a valid UK VAT number",
      );
      expect(mockCreateCommercialInvoiceIntent).not.toHaveBeenCalled();
      expect(mockReserveCommercialProviderOperation).not.toHaveBeenCalled();
      expect(stripe.invoices.create).not.toHaveBeenCalled();

      // Once the setting is corrected, a retry goes through.
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: VAT,
      });
      await createDraft();

      expect(mockCreateCommercialInvoiceIntent).toHaveBeenCalledTimes(1);
      expect(stripe.invoices.create.mock.calls[0][0]).toMatchObject({
        custom_fields: [vatField],
        metadata: { commercial_supplier_uk_vat: VAT },
      });
    });

    it("never adds the number to a USD draft or its operation", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: VAT,
      });
      stripe.invoices.listLineItems.mockResolvedValueOnce({ data: [] });

      await createStripeCommercialInvoiceDraft({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        reason: "Customer accepted the pilot",
      });

      expect(mockGetServerSettings).not.toHaveBeenCalled();
      expect(
        mockReserveCommercialProviderOperation.mock.calls[0][0].request,
      ).toEqual({ order_version: 4, invoice_id: "ci_1" });
      const params = stripe.invoices.create.mock.calls[0][0];
      expect(params.custom_fields).toEqual([]);
      expect(params.metadata).not.toHaveProperty("commercial_supplier_uk_vat");
    });

    it("sends a GBP draft carrying exactly its recorded number", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: VAT,
      });
      setupGbpSend(
        gbpStripeInvoice({
          custom_fields: [vatField],
          metadata: { commercial_supplier_uk_vat: VAT },
        }),
      );

      await send();

      expect(stripe.invoices.update).not.toHaveBeenCalled();
      expect(stripe.invoices.finalizeInvoice).toHaveBeenCalled();
      expect(stripe.invoices.sendInvoice).toHaveBeenCalled();
    });

    it.each([
      ["missing", []],
      ["duplicated", [vatField, vatField]],
      ["wrong", [{ name: "UK VAT reg. no.", value: "GB 000 0000 00" }]],
    ])(
      "rejects a GBP invoice whose recorded number is %s",
      async (_label, custom_fields) => {
        mockGetServerSettings.mockResolvedValue({
          commercial_receivables_uk_vat_number: VAT,
        });
        setupGbpSend(
          gbpStripeInvoice({
            custom_fields,
            metadata: { commercial_supplier_uk_vat: VAT },
          }),
        );

        await expect(send()).rejects.toThrow("custom fields");
        expect(stripe.invoices.update).not.toHaveBeenCalled();
        expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
      },
    );

    it("rejects a GBP invoice with a number its metadata does not record", async () => {
      setupGbpSend(gbpStripeInvoice({ custom_fields: [vatField] }));

      await expect(send()).rejects.toThrow("custom fields");
      expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
    });

    it("rejects the number on a USD invoice, even with GBP-style metadata", async () => {
      const invoice = invoiceFixture({ status: "draft" });
      mockGetCommercialOrder.mockResolvedValue(
        orderFixture({ invoices: [invoice] }),
      );
      mockGetCommercialInvoice.mockResolvedValue(invoice);
      stripe.invoices.retrieve.mockResolvedValue(
        stripeInvoiceFixture({
          custom_fields: [vatField],
          metadata: {
            ...stripeInvoiceFixture().metadata,
            commercial_supplier_uk_vat: VAT,
          },
        }),
      );

      await expect(send()).rejects.toThrow("custom fields");
      expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
    });

    it("updates a GBP draft written without the number before sending it", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: VAT,
      });
      const draft = gbpStripeInvoice({
        custom_fields: [],
        metadata: { commercial_supplier_uk_vat: "none" },
      });
      const normalized = gbpStripeInvoice({
        custom_fields: [vatField],
        metadata: { commercial_supplier_uk_vat: VAT },
      });
      setupGbpSend(draft, { ...normalized, status: "open" });
      stripe.invoices.update.mockResolvedValue(normalized);

      await send();

      expect(
        mockReserveCommercialProviderOperation.mock.calls[0][0].request,
      ).toEqual({ provider_invoice_id: "in_1", supplier_uk_vat_number: VAT });
      expect(stripe.invoices.update).toHaveBeenCalledWith(
        "in_1",
        expect.objectContaining({
          custom_fields: [vatField],
          metadata: { commercial_supplier_uk_vat: VAT },
        }),
        { idempotencyKey: "invoice-send:key:supplier-tax" },
      );
      expect(stripe.invoices.update.mock.invocationCallOrder[0]).toBeLessThan(
        stripe.invoices.finalizeInvoice.mock.invocationCallOrder[0],
      );
      expect(stripe.invoices.sendInvoice).toHaveBeenCalled();
    });

    it("replays the draft update with the captured number after a setting change", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: "GB 987 6543 21",
      });
      mockGetCommercialProviderOperationByIdempotencyKey.mockResolvedValue({
        status: "indeterminate",
        request: { provider_invoice_id: "in_1", supplier_uk_vat_number: VAT },
      });
      const normalized = gbpStripeInvoice({
        custom_fields: [vatField],
        metadata: { commercial_supplier_uk_vat: VAT },
      });
      setupGbpSend(gbpStripeInvoice(), { ...normalized, status: "open" });
      stripe.invoices.update.mockResolvedValue(normalized);

      await send();

      expect(mockGetServerSettings).not.toHaveBeenCalled();
      expect(stripe.invoices.update).toHaveBeenCalledWith(
        "in_1",
        expect.objectContaining({
          custom_fields: [vatField],
          metadata: { commercial_supplier_uk_vat: VAT },
        }),
        { idempotencyKey: "invoice-send:key:supplier-tax" },
      );
    });

    it("never rewrites a finalized GBP invoice after the setting changes", async () => {
      mockGetServerSettings.mockResolvedValue({
        commercial_receivables_uk_vat_number: "GB 987 6543 21",
      });
      const open = gbpStripeInvoice({
        status: "open",
        custom_fields: [vatField],
        metadata: { commercial_supplier_uk_vat: VAT },
      });
      setupGbpSend(open, open);

      await send();

      expect(stripe.invoices.update).not.toHaveBeenCalled();
      expect(stripe.invoices.finalizeInvoice).not.toHaveBeenCalled();
      expect(stripe.invoices.sendInvoice).toHaveBeenCalled();
    });
  });

  it("rejects reconciliation across Stripe test/live modes before updating state", async () => {
    const invoice = invoiceFixture({ status: "open" });
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({ status: "paid", livemode: true }),
    );

    await expect(
      reconcileStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        reason: "Reconcile Stripe invoice",
      }),
    ).rejects.toThrow("mode does not match");

    expect(mockUpdateCommercialInvoiceProvider).not.toHaveBeenCalled();
  });

  it("stops webhook reconciliation when its resolved customer is frozen", async () => {
    const customerAccountId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    mockGetCommercialOrder.mockResolvedValue(
      orderFixture({ customer_account_id: customerAccountId }),
    );
    const registerAccount = jest.fn(async () => {
      throw Object.assign(new Error("billing is frozen for this account"), {
        status: 423,
      });
    });

    await expect(
      runInBillingAuthorityContext({
        operation: "commercial-maintenance",
        request_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        register_account: registerAccount,
        fn: async () =>
          await reconcileStripeCommercialInvoice({
            id: "co_1",
            commercial_invoice_id: "ci_1",
            reason: "Reconcile Stripe webhook",
            event_source: "stripe-webhook",
            event_idempotency_key: "evt_frozen_invoice",
          }),
      }),
    ).rejects.toMatchObject({ status: 423 });

    expect(registerAccount).toHaveBeenCalledWith(customerAccountId);
    expect(mockGetCommercialInvoice).not.toHaveBeenCalled();
    expect(stripe.invoices.retrieve).not.toHaveBeenCalled();
  });

  it("fails closed when the provider amount differs from the approved order", async () => {
    const invoice = invoiceFixture({ status: "open" });
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({ status: "paid", total: 390001 }),
    );

    await expect(
      reconcileStripeCommercialInvoice({
        id: "co_1",
        commercial_invoice_id: "ci_1",
        reason: "Verify the provider state",
      }),
    ).rejects.toThrow("total does not match");
    expect(mockUpdateCommercialInvoiceProvider).not.toHaveBeenCalled();
  });

  it("does not turn Stripe's unpaid invoice-payment placeholder into a payment", async () => {
    const invoice = invoiceFixture({ status: "open" });
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({
        status: "open",
        payments: {
          data: [
            {
              id: "inpay_pending",
              amount_paid: null,
              amount_requested: 390000,
              created: 1787529500,
              status: "open",
              status_transitions: { paid_at: null },
              payment: {
                type: "payment_intent",
                payment_intent: {
                  id: "pi_pending",
                  status: "requires_payment_method",
                  payment_method_types: ["card", "us_bank_account"],
                },
              },
            },
          ],
        },
      }),
    );

    await reconcileStripeCommercialInvoice({
      id: "co_1",
      commercial_invoice_id: "ci_1",
      reason: "Reconcile unpaid Stripe invoice",
    });

    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_payments: [],
        skip_if_unchanged: true,
        provider_snapshot: expect.objectContaining({
          payments: [
            expect.objectContaining({
              id: "inpay_pending",
              status: "open",
              payment_intent_status: "requires_payment_method",
            }),
          ],
        }),
      }),
    );
  });

  it("reconciles paid amounts and provider payments without account credit", async () => {
    const invoice = invoiceFixture({ status: "open" });
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({
        status: "paid",
        amount_due: 390000,
        amount_remaining: 0,
        amount_paid: 390000,
        status_transitions: { paid_at: 1787529600 },
        payments: {
          data: [
            {
              id: "inpay_1",
              amount_paid: 390000,
              status: "paid",
              status_transitions: { paid_at: 1787529600 },
              payment: {
                type: "payment_intent",
                payment_intent: {
                  id: "pi_1",
                  payment_method_types: ["card"],
                },
              },
            },
          ],
        },
      }),
    );

    await reconcileStripeCommercialInvoice({
      id: "co_1",
      commercial_invoice_id: "ci_1",
      reason: "Reconcile Stripe invoice",
      event_source: "stripe-webhook",
      event_idempotency_key: "evt_1",
    });

    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        amount_due: "0.0000000000",
        amount_paid: "3900.0000000000",
        collection_state: "paid",
        event_source: "stripe-webhook",
        event_idempotency_key: "evt_1",
        provider_payments: [
          expect.objectContaining({
            id: "inpay_1",
            amount: "3900.0000000000",
            method: "card",
            status: "succeeded",
          }),
        ],
      }),
    );
  });

  function paidInvoiceWithPayments(data: any[]) {
    return stripeInvoiceFixture({
      status: "paid",
      amount_due: 390000,
      amount_remaining: 0,
      amount_paid: 390000,
      status_transitions: { paid_at: 1787529600 },
      payments: { data },
    });
  }

  async function reconcileForTest(key: string) {
    return await reconcileStripeCommercialInvoice({
      id: "co_1",
      commercial_invoice_id: "ci_1",
      reason: "Reconcile Stripe invoice",
      event_source: "stripe-webhook",
      event_idempotency_key: key,
    });
  }

  it("passes payments made outside Stripe on for evidence checks instead of recording them", async () => {
    // After invoices.pay(paid_out_of_band) the manual evidence row is the
    // payment; Stripe's payment record must not become a second payment.
    mockGetCommercialInvoice.mockResolvedValue(
      invoiceFixture({ status: "paid" }),
    );
    stripe.invoices.retrieve.mockResolvedValue(
      paidInvoiceWithPayments([
        {
          id: "inpay_oob",
          amount_paid: 390000,
          amount_requested: 390000,
          status: "paid",
          status_transitions: { paid_at: 1787529600 },
          payment: { type: "payment_record", payment_record: "prec_1" },
        },
        {
          id: "inpay_canceled",
          amount_paid: null,
          amount_requested: 390000,
          status: "canceled",
          payment: {
            type: "payment_intent",
            payment_intent: { id: "pi_canceled", status: "canceled" },
          },
        },
      ]),
    );

    await reconcileForTest("evt_oob");

    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        amount_paid: "3900.0000000000",
        collection_state: "paid",
        provider_payments: [],
        off_stripe_payments: [
          { id: "inpay_oob", amount: "3900.0000000000", currency: "usd" },
        ],
      }),
    );
  });

  it("records charge-backed invoice payments with their charge id", async () => {
    mockGetCommercialInvoice.mockResolvedValue(
      invoiceFixture({ status: "paid" }),
    );
    stripe.invoices.retrieve.mockResolvedValue(
      paidInvoiceWithPayments([
        {
          id: "inpay_charge",
          amount_paid: 390000,
          status: "paid",
          status_transitions: { paid_at: 1787529600 },
          payment: { type: "charge", charge: "ch_1" },
        },
      ]),
    );

    await reconcileForTest("evt_charge");

    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        provider_payments: [
          expect.objectContaining({
            id: "inpay_charge",
            underlying_payment_id: "ch_1",
          }),
        ],
        off_stripe_payments: [],
      }),
    );
  });

  it("fails closed on a paid invoice payment of an unknown type", async () => {
    mockGetCommercialInvoice.mockResolvedValue(
      invoiceFixture({ status: "paid" }),
    );
    stripe.invoices.retrieve.mockResolvedValue(
      paidInvoiceWithPayments([
        {
          id: "inpay_new",
          amount_paid: 390000,
          status: "paid",
          payment: { type: "something_new" },
        },
      ]),
    );

    await expect(reconcileForTest("evt_unknown")).rejects.toThrow(
      "unsupported type",
    );
    expect(mockUpdateCommercialInvoiceProvider).not.toHaveBeenCalled();
  });

  it("marks an open Stripe invoice paid out of band before recording manual evidence", async () => {
    const invoice = invoiceFixture({ status: "open" });
    const order = orderFixture({ invoices: [invoice] });
    const providerApplied = {
      ...order,
      version: 5,
      collection_state: "paid" as const,
    };
    mockGetCommercialOrder.mockResolvedValue(order);
    mockGetCommercialInvoice.mockResolvedValue(invoice);
    mockUpdateCommercialInvoiceProvider.mockResolvedValue(providerApplied);
    stripe.invoices.retrieve.mockResolvedValue(
      stripeInvoiceFixture({ status: "open" }),
    );

    await recordStripeAwareCommercialManualPayment({
      id: "co_1",
      account_id: "admin-1",
      expected_version: 4,
      amount: "3900",
      currency: "usd",
      method: "check",
      evidence_reference: "check-123",
      reason: "Check cleared at the bank",
    });

    expect(stripe.invoices.pay).toHaveBeenCalledWith(
      "in_1",
      { paid_out_of_band: true },
      expect.objectContaining({
        idempotencyKey: "manual-settlement-provider:key:pay-out-of-band",
      }),
    );
    expect(mockUpdateCommercialInvoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        collection_state: "paid",
        provider_payments: [],
      }),
    );
    expect(mockRecordManualCommercialPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        expected_version: 5,
        evidence_reference: "check-123",
        idempotency_key: "manual-settlement-provider:key:manual-evidence",
      }),
    );
  });

  it("returns the prior result when manual Stripe settlement is replayed", async () => {
    const invoice = invoiceFixture({ status: "paid" });
    const order = orderFixture({
      collection_state: "paid",
      invoices: [invoice],
      payments: [
        {
          id: "payment_1",
          commercial_order_id: "co_1",
          commercial_invoice_id: "ci_1",
          provider: "manual",
          amount: "3900.0000000000",
          currency: "usd",
          status: "succeeded",
          received_at: "2026-08-23T00:00:00.000Z",
          method: "check",
          recorded_by_account_id: "admin-1",
          evidence_reference: "check-123",
          idempotency_key: "manual-settlement-provider:key:manual-evidence",
          created_at: "2026-08-23T00:00:00.000Z",
          updated_at: "2026-08-23T00:00:00.000Z",
        },
      ],
    });
    mockGetCommercialOrder.mockResolvedValue(order);

    await expect(
      recordStripeAwareCommercialManualPayment({
        id: "co_1",
        account_id: "admin-1",
        expected_version: 4,
        amount: "3900",
        currency: "usd",
        method: "check",
        evidence_reference: "check-123",
        reason: "Check cleared at the bank",
      }),
    ).resolves.toBe(order);

    expect(mockReserveCommercialProviderOperation).not.toHaveBeenCalled();
    expect(stripe.invoices.pay).not.toHaveBeenCalled();
    expect(mockRecordManualCommercialPayment).not.toHaveBeenCalled();
  });

  it("queues same-site commercial metadata and rejects foreign-site events", async () => {
    await expect(
      acceptCommercialStripeWebhookEvent({
        id: "evt_1",
        type: "invoice.paid",
        livemode: false,
        created: 1787529600,
        data: { object: stripeInvoiceFixture({ status: "paid" }) },
      }),
    ).resolves.toBe(true);

    expect(mockEnqueueCommercialStripeEvent).toHaveBeenCalledWith({
      event_id: "evt_1",
      event_type: "invoice.paid",
      livemode: false,
      commercial_order_id: "co_1",
      commercial_invoice_id: "ci_1",
      provider_invoice_id: "in_1",
      created: 1787529600,
    });

    mockEnqueueCommercialStripeEvent.mockClear();
    await expect(
      acceptCommercialStripeWebhookEvent({
        id: "evt_2",
        type: "invoice.paid",
        data: {
          object: stripeInvoiceFixture({
            metadata: {
              flow: "commercial_order",
              cocalc_site: SITE,
            },
          }),
        },
      }),
    ).resolves.toBe(true);
    expect(mockEnqueueCommercialStripeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_id: "evt_2",
        commercial_order_id: undefined,
      }),
    );
    mockEnqueueCommercialStripeEvent.mockClear();
    await expect(
      acceptCommercialStripeWebhookEvent({
        id: "evt_3",
        type: "invoice.paid",
        data: {
          object: stripeInvoiceFixture({
            metadata: {
              flow: "commercial_order",
              commercial_order_id: "co_1",
              commercial_invoice_id: "ci_1",
              cocalc_site: "other.cocalc.ai",
            },
          }),
        },
      }),
    ).resolves.toBe(false);
    expect(mockEnqueueCommercialStripeEvent).not.toHaveBeenCalled();

    await expect(
      acceptCommercialStripeWebhookEvent({
        id: "evt_4",
        type: "invoice.paid",
        data: {
          object: stripeInvoiceFixture({
            metadata: {
              flow: "commercial_order",
              commercial_order_id: "co_1",
              commercial_invoice_id: "ci_1",
            },
          }),
        },
      }),
    ).resolves.toBe(false);
    expect(mockEnqueueCommercialStripeEvent).not.toHaveBeenCalled();
  });

  it("queues Stripe quote events with quote identities", async () => {
    await expect(
      acceptCommercialStripeWebhookEvent({
        id: "evt_quote_1",
        type: "quote.finalized",
        livemode: false,
        created: 1787529600,
        data: {
          object: {
            id: "qt_1",
            object: "quote",
            invoice: null,
            metadata: {
              flow: "commercial_quote",
              commercial_order_id: "co_1",
              commercial_quote_id: "cq_1",
              cocalc_site: SITE,
            },
          },
        },
      }),
    ).resolves.toBe(true);

    expect(mockEnqueueCommercialStripeEvent).toHaveBeenCalledWith({
      event_id: "evt_quote_1",
      event_type: "quote.finalized",
      livemode: false,
      commercial_order_id: "co_1",
      commercial_quote_id: "cq_1",
      commercial_invoice_id: undefined,
      provider_quote_id: "qt_1",
      provider_invoice_id: null,
      created: 1787529600,
    });
  });

  it("routes accepted commercial webhooks from a non-seed bay to the seed", async () => {
    const commercialOrders = jest.fn().mockResolvedValue(undefined);
    const bayOps = jest.fn(() => ({ commercialOrders }));
    mockGetConfiguredBayId.mockReturnValue("worker-bay");
    mockGetInterBayBridge.mockReturnValue({ bayOps });

    await expect(
      acceptCommercialStripeWebhookEvent({
        id: "evt_remote",
        type: "invoice.updated",
        livemode: false,
        data: { object: stripeInvoiceFixture() },
      }),
    ).resolves.toBe(true);

    expect(bayOps).toHaveBeenCalledWith("seed-bay", { timeout_ms: 30_000 });
    expect(commercialOrders).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "stripeWebhook",
        actor_account_id: "00000000-0000-0000-0000-000000000000",
        payload: expect.objectContaining({ event_id: "evt_remote" }),
      }),
    );
    expect(mockEnqueueCommercialStripeEvent).not.toHaveBeenCalled();
  });
});

describe("commercialInvoiceVatWarnings", () => {
  it("warns about an EU or UK invoice whose memo names no VAT ID", () => {
    const { commercialInvoiceVatWarnings } = require("./stripe");
    expect(
      commercialInvoiceVatWarnings({
        billing_address: { country: "ES" },
        memo: "1,000 seats",
      }),
    ).toEqual([expect.stringContaining("names no VAT ID")]);
    expect(
      commercialInvoiceVatWarnings({ billing_address: { country: "GB" } }),
    ).toHaveLength(1);
  });

  it("does not warn when the memo names the VAT ID, or outside the EU and UK", () => {
    const { commercialInvoiceVatWarnings } = require("./stripe");
    expect(
      commercialInvoiceVatWarnings({
        billing_address: { country: "ES" },
        memo: "Customer VAT ID: ESQ1518001A. Reverse charge.",
      }),
    ).toEqual([]);
    expect(
      commercialInvoiceVatWarnings({ billing_address: { country: "US" } }),
    ).toEqual([]);
    expect(commercialInvoiceVatWarnings({})).toEqual([]);
  });
});
