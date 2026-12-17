/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  isValidUkVatNumberSetting,
  SUPPLIER_UK_VAT_FIELD_NAME,
  supplierUkVatNumberFor,
} from "@cocalc/util/commercial-orders";

// Stripe invoice metadata recording the supplier VAT number written to the
// invoice. Stripe drops metadata set to "", so absence is recorded as "none".
export const SUPPLIER_UK_VAT_METADATA_KEY = "commercial_supplier_uk_vat";
const SUPPLIER_UK_VAT_NONE = "none";
// Provider operation request key holding the value captured for it.
const OPERATION_REQUEST_KEY = "supplier_uk_vat_number";

function isGbp(currency: string | null | undefined): boolean {
  return `${currency ?? ""}`.trim().toLowerCase() === "gbp";
}

/** The seller's UK VAT number to show for a document in this currency. */
export async function supplierUkVatNumber(
  currency: string | null | undefined,
): Promise<string | undefined> {
  if (!isGbp(currency)) return undefined;
  const value = (await getServerSettings())
    .commercial_receivables_uk_vat_number;
  if (!isValidUkVatNumberSetting(value)) {
    throw Error(
      "the UK VAT registration number site setting is not a valid UK VAT number",
    );
  }
  return supplierUkVatNumberFor(currency, value);
}

/** The supplier VAT number captured for one provider operation. */
export type OperationSupplierUkVat = {
  value?: string;
  // false: not GBP, or an operation reserved before the number was captured;
  // such an operation writes no supplier field or metadata.
  recorded: boolean;
  // merged into the provider operation request
  request: Record<string, string>;
};

/**
 * Read the setting once per provider operation, store it in the operation
 * request, and reuse it on a replay, so Stripe always receives identical
 * parameters under the operation's idempotency keys.
 */
export async function supplierUkVatForOperation(
  currency: string | null | undefined,
  prior?: { request?: Record<string, unknown> } | null,
): Promise<OperationSupplierUkVat> {
  if (!isGbp(currency)) return { recorded: false, request: {} };
  if (prior) {
    const value = prior.request?.[OPERATION_REQUEST_KEY];
    if (typeof value !== "string") return { recorded: false, request: {} };
    return {
      value: value || undefined,
      recorded: true,
      request: { [OPERATION_REQUEST_KEY]: value },
    };
  }
  const value = await supplierUkVatNumber(currency);
  return {
    value,
    recorded: true,
    request: { [OPERATION_REQUEST_KEY]: value ?? "" },
  };
}

/** Stripe invoice custom field carrying the seller's UK VAT number. */
export function supplierTaxCustomFields(
  ukVatNumber: string | undefined,
): Array<{ name: string; value: string }> {
  return ukVatNumber
    ? [{ name: SUPPLIER_UK_VAT_FIELD_NAME, value: ukVatNumber }]
    : [];
}

/** Invoice metadata recording what the operation wrote. */
export function supplierTaxMetadata(
  supplier: OperationSupplierUkVat,
): Record<string, string> {
  return supplier.recorded
    ? {
        [SUPPLIER_UK_VAT_METADATA_KEY]: supplier.value ?? SUPPLIER_UK_VAT_NONE,
      }
    : {};
}

/** Whether a Stripe invoice already records exactly this operation's value. */
export function hasSupplierTaxMetadata(
  metadata: unknown,
  supplier: OperationSupplierUkVat,
): boolean {
  return (
    (metadata as Record<string, unknown> | null | undefined)?.[
      SUPPLIER_UK_VAT_METADATA_KEY
    ] === supplierTaxMetadata(supplier)[SUPPLIER_UK_VAT_METADATA_KEY]
  );
}

/**
 * The supplier custom fields a Stripe invoice must carry: for GBP, exactly the
 * value recorded in its metadata when it was written (none if nothing was
 * recorded); never any for other currencies. A later setting change does not
 * affect an invoice that was already written.
 */
export function expectedSupplierTaxCustomFields(
  currency: string | null | undefined,
  metadata: unknown,
): Array<{ name: string; value: string }> {
  if (!isGbp(currency)) return [];
  const recorded = (metadata as Record<string, unknown> | null | undefined)?.[
    SUPPLIER_UK_VAT_METADATA_KEY
  ];
  return typeof recorded === "string" && recorded !== SUPPLIER_UK_VAT_NONE
    ? supplierTaxCustomFields(recorded)
    : [];
}
