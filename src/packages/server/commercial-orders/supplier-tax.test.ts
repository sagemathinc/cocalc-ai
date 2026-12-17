/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { inflateSync } from "node:zlib";

import { supplierUkVatNumberFor } from "@cocalc/util/commercial-orders";

import { renderCommercialQuotePdf } from "./quote-document";
import {
  expectedSupplierTaxCustomFields,
  hasSupplierTaxMetadata,
  supplierTaxCustomFields,
  supplierTaxMetadata,
  supplierUkVatForOperation,
  supplierUkVatNumber,
} from "./supplier-tax";

let settings: Record<string, unknown> = {};
const mockGetServerSettings = jest.fn(async () => settings);
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: () => mockGetServerSettings(),
}));

// The text drawn on a pdf-lib PDF: its content streams are Flate-compressed
// and draw standard-font text as hex strings.
function pdfText(document: Buffer): string {
  const raw = document.toString("latin1");
  const text: string[] = [];
  for (const [, stream] of raw.matchAll(
    /stream\r?\n([\s\S]*?)\r?\nendstream/g,
  )) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(stream, "latin1")).toString("latin1");
    } catch {
      content = stream;
    }
    for (const [, value] of content.matchAll(/<([0-9A-Fa-f]*)>\s*Tj/g)) {
      text.push(Buffer.from(value, "hex").toString("latin1"));
    }
  }
  return text.join("\n");
}

describe("seller UK VAT number", () => {
  beforeEach(() => {
    settings = {};
    mockGetServerSettings.mockClear();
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

  it("reads the site setting for GBP only", async () => {
    settings = { commercial_receivables_uk_vat_number: "GB 123 4567 89" };
    expect(await supplierUkVatNumber("gbp")).toBe("GB 123 4567 89");
    expect(mockGetServerSettings).toHaveBeenCalledTimes(1);
    expect(await supplierUkVatNumber("usd")).toBeUndefined();
    // USD documents never depend on the settings lookup
    expect(mockGetServerSettings).toHaveBeenCalledTimes(1);
    settings = {};
    expect(await supplierUkVatNumber("gbp")).toBeUndefined();
  });

  it("refuses to print an invalid configured number", async () => {
    settings = { commercial_receivables_uk_vat_number: "GB 123\nPaid" };
    await expect(supplierUkVatNumber("gbp")).rejects.toThrow(
      "not a valid UK VAT number",
    );
    expect(await supplierUkVatNumber("usd")).toBeUndefined();
  });

  it("captures the number once per provider operation", async () => {
    settings = { commercial_receivables_uk_vat_number: "GB 123 4567 89" };
    const first = await supplierUkVatForOperation("gbp");
    expect(first).toEqual({
      value: "GB 123 4567 89",
      recorded: true,
      request: { supplier_uk_vat_number: "GB 123 4567 89" },
    });
    // A replay reuses the stored request, not the changed setting.
    settings = { commercial_receivables_uk_vat_number: "GB 987 6543 21" };
    expect(
      await supplierUkVatForOperation("gbp", { request: first.request }),
    ).toEqual(first);
    // Explicit absence is captured too.
    settings = {};
    const none = await supplierUkVatForOperation("gbp");
    expect(none).toEqual({
      value: undefined,
      recorded: true,
      request: { supplier_uk_vat_number: "" },
    });
    settings = { commercial_receivables_uk_vat_number: "GB 987 6543 21" };
    expect(
      await supplierUkVatForOperation("gbp", { request: none.request }),
    ).toEqual(none);
    // An operation reserved before capture keeps writing nothing.
    expect(
      await supplierUkVatForOperation("gbp", { request: { other: "x" } }),
    ).toEqual({ recorded: false, request: {} });
    mockGetServerSettings.mockClear();
    expect(await supplierUkVatForOperation("usd")).toEqual({
      recorded: false,
      request: {},
    });
    expect(mockGetServerSettings).not.toHaveBeenCalled();
  });

  it("records the written value in invoice metadata and expects exactly it", () => {
    const withNumber = {
      value: "GB 123 4567 89",
      recorded: true,
      request: {},
    };
    const without = { recorded: true, request: {} };
    expect(supplierTaxCustomFields(undefined)).toEqual([]);
    expect(supplierTaxCustomFields("GB 123 4567 89")).toEqual([
      { name: "UK VAT reg. no.", value: "GB 123 4567 89" },
    ]);
    expect(supplierTaxMetadata(withNumber)).toEqual({
      commercial_supplier_uk_vat: "GB 123 4567 89",
    });
    expect(supplierTaxMetadata(without)).toEqual({
      commercial_supplier_uk_vat: "none",
    });
    expect(supplierTaxMetadata({ recorded: false, request: {} })).toEqual({});
    expect(
      hasSupplierTaxMetadata(supplierTaxMetadata(withNumber), withNumber),
    ).toBe(true);
    expect(hasSupplierTaxMetadata({}, without)).toBe(false);

    expect(
      expectedSupplierTaxCustomFields("gbp", supplierTaxMetadata(withNumber)),
    ).toEqual([{ name: "UK VAT reg. no.", value: "GB 123 4567 89" }]);
    expect(
      expectedSupplierTaxCustomFields("gbp", supplierTaxMetadata(without)),
    ).toEqual([]);
    expect(expectedSupplierTaxCustomFields("gbp", {})).toEqual([]);
    expect(
      expectedSupplierTaxCustomFields("usd", supplierTaxMetadata(withNumber)),
    ).toEqual([]);
  });

  it("prints the number on a GBP quote PDF only when given", async () => {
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
    const without = pdfText(await renderCommercialQuotePdf(opts));
    const withVat = pdfText(
      await renderCommercialQuotePdf({
        ...opts,
        supplier_uk_vat_number: "GB 123 4567 89",
      }),
    );
    expect(without).toContain("Q-1-01");
    expect(without).not.toContain("UK VAT reg. no.");
    expect(withVat).toContain("UK VAT reg. no. GB 123 4567 89");
  });
});
