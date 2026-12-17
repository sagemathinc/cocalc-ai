/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { supplierUkVatNumberFor } from "@cocalc/util/commercial-orders";

import { renderCommercialQuotePdf } from "./quote-document";
import {
  supplierTaxCustomFields,
  supplierUkVatNumber,
  withoutSupplierTaxFields,
} from "./supplier-tax";

let settings: Record<string, unknown> = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => settings,
}));

describe("seller UK VAT number", () => {
  beforeEach(() => {
    settings = {};
  });

  it("applies only to GBP documents and only when configured", () => {
    expect(supplierUkVatNumberFor("gbp", " GB 123 4567 89 ")).toBe(
      "GB 123 4567 89",
    );
    expect(supplierUkVatNumberFor("GBP", "GB 123 4567 89")).toBe(
      "GB 123 4567 89",
    );
    expect(supplierUkVatNumberFor("usd", "GB 123 4567 89")).toBeUndefined();
    expect(supplierUkVatNumberFor("gbp", "  ")).toBeUndefined();
    expect(supplierUkVatNumberFor("gbp", undefined)).toBeUndefined();
  });

  it("reads the site setting", async () => {
    settings = { commercial_receivables_uk_vat_number: "GB 123 4567 89" };
    expect(await supplierUkVatNumber("gbp")).toBe("GB 123 4567 89");
    expect(await supplierUkVatNumber("usd")).toBeUndefined();
    settings = {};
    expect(await supplierUkVatNumber("gbp")).toBeUndefined();
  });

  it("adds an invoice custom field that the approved-terms check ignores", () => {
    expect(supplierTaxCustomFields(undefined)).toEqual([]);
    const fields = [
      { name: "PO number", value: "PO-1" },
      ...supplierTaxCustomFields("GB 123 4567 89"),
    ];
    expect(fields).toEqual([
      { name: "PO number", value: "PO-1" },
      { name: "UK VAT reg. no.", value: "GB 123 4567 89" },
    ]);
    expect(withoutSupplierTaxFields(fields)).toEqual([
      { name: "PO number", value: "PO-1" },
    ]);
  });

  it("renders a quote PDF with and without the VAT number", async () => {
    const preview = {
      organization_name: "Example University",
      billing_contacts: [],
      billing_address: null,
      currency: "gbp",
      subtotal: "100.00",
      total: "100.00",
      items: [
        {
          description: "Site license",
          quantity: 1,
          unit_amount: "100.00",
          subtotal: "100.00",
        },
      ],
    } as any;
    const opts = {
      quote_number: "Q-1-01",
      issued_at: "2027-01-05T00:00:00.000Z",
      valid_until: "2027-02-01T00:00:00.000Z",
      preview,
    };
    const without = await renderCommercialQuotePdf(opts);
    const withVat = await renderCommercialQuotePdf({
      ...opts,
      supplier_uk_vat_number: "GB 123 4567 89",
    });
    expect(without.length).toBeGreaterThan(0);
    expect(withVat.length).toBeGreaterThan(without.length);
  });
});
