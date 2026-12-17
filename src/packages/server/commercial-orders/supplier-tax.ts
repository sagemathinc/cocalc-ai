/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  SUPPLIER_UK_VAT_FIELD_NAME,
  supplierUkVatNumberFor,
} from "@cocalc/util/commercial-orders";

/** The seller's UK VAT number to show for a document in this currency. */
export async function supplierUkVatNumber(
  currency: string,
): Promise<string | undefined> {
  const settings = await getServerSettings();
  return supplierUkVatNumberFor(
    currency,
    settings.commercial_receivables_uk_vat_number,
  );
}

/** Stripe invoice custom field carrying the seller's UK VAT number. */
export function supplierTaxCustomFields(
  ukVatNumber: string | undefined,
): Array<{ name: string; value: string }> {
  return ukVatNumber
    ? [{ name: SUPPLIER_UK_VAT_FIELD_NAME, value: ukVatNumber }]
    : [];
}

/**
 * The supplier VAT field is informational and follows the site setting, so it
 * is not compared when checking an invoice against its approved order.
 */
export function withoutSupplierTaxFields<T extends { name?: unknown }>(
  fields: readonly T[],
): T[] {
  return fields.filter(({ name }) => name !== SUPPLIER_UK_VAT_FIELD_NAME);
}
