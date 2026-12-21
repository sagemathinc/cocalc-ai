/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Alert, Flex, Tag, Typography } from "antd";
import type { ReactNode } from "react";

import { Icon } from "@cocalc/frontend/components";
import type {
  CommercialCollectionState,
  CommercialFulfillmentState,
  CommercialOrder,
  CommercialOrderDiagnostics,
  CommercialOrderSummary,
  CommercialReceivableAmounts,
  CommercialWorkflowState,
} from "@cocalc/util/commercial-orders";

const { Text } = Typography;

export const WORKFLOW_LABELS: Record<CommercialWorkflowState, string> = {
  draft: "Draft",
  awaiting_customer: "Awaiting customer",
  ready_to_invoice: "Ready to invoice",
  awaiting_payment: "Awaiting payment",
  complete: "Complete",
  cancelled: "Cancelled",
};

export const COLLECTION_LABELS: Record<CommercialCollectionState, string> = {
  not_invoiced: "Not invoiced",
  draft_invoice: "Draft invoice",
  open: "Open",
  partially_paid: "Partially paid",
  paid: "Paid",
  overdue: "Overdue",
  void: "Void",
  uncollectible: "Uncollectible",
  waived: "Waived",
};

export const FULFILLMENT_LABELS: Record<CommercialFulfillmentState, string> = {
  not_provisioned: "Not provisioned",
  provisioned: "Provisioned",
  ended: "Ended",
};

export function formatMoney(amount: string, currency: string): string {
  const value = Number(amount);
  if (!Number.isFinite(value)) return `${amount} ${currency.toUpperCase()}`;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currency.toUpperCase(),
    }).format(value);
  } catch {
    return `${amount} ${currency.toUpperCase()}`;
  }
}

// Receivable balances keyed by currency. Older servers only send the
// USD-only legacy `amounts`, so map those onto the per-currency shape.
export function receivableAmountsByCurrency(
  diagnostics: Pick<
    CommercialOrderDiagnostics,
    "amounts" | "amounts_by_currency"
  >,
): Record<string, Partial<CommercialReceivableAmounts>> {
  if (diagnostics.amounts_by_currency) return diagnostics.amounts_by_currency;
  return {
    usd: {
      invoice_outstanding: diagnostics.amounts.open_amount,
      invoice_overdue: diagnostics.amounts.overdue_amount,
      fulfilled_invoice_outstanding:
        diagnostics.amounts.fulfilled_unpaid_amount,
    },
  };
}

/**
 * One receivable balance in every currency that has it, side by side
 * (e.g. "$3,900.00 + £16,666.00"). Never converts or sums across currencies.
 */
export function formatReceivableAmount(
  diagnostics: Pick<
    CommercialOrderDiagnostics,
    "amounts" | "amounts_by_currency"
  >,
  field: keyof CommercialReceivableAmounts,
): string {
  const parts = Object.entries(receivableAmountsByCurrency(diagnostics))
    .filter(([, amounts]) => Number(amounts[field] ?? 0) !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amounts]) => formatMoney(amounts[field]!, currency));
  return parts.length ? parts.join(" + ") : formatMoney("0", "usd");
}

export function formatDate(value?: string | null): string {
  if (!value) return "Not set";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString();
}

export function formatShortId(value?: string | null): string {
  if (!value) return "Not set";
  if (value.length <= 16) return value;
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

export function humanizeKey(value: string): string {
  return value
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

export function formatReceivablesError(error: unknown): string {
  const value = `${error}`;
  if (!value.includes("disabled by site settings")) return value;
  return `${value}. Enable the corresponding Billing & Commerce → Accounts Receivable feature flag in Admin → Site Settings, then retry.`;
}

export function downloadBase64Pdf(content: string, filename: string): void {
  const binary = atob(content);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "application/pdf" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function StateTriplet({
  order,
  compact = false,
}: {
  order: Pick<
    CommercialOrder | CommercialOrderSummary,
    "workflow_state" | "collection_state" | "fulfillment_state"
  >;
  compact?: boolean;
}) {
  const states: Array<{ label: string; value: string }> = [
    { label: "Workflow", value: WORKFLOW_LABELS[order.workflow_state] },
    { label: "Collection", value: COLLECTION_LABELS[order.collection_state] },
    {
      label: "Fulfillment",
      value: FULFILLMENT_LABELS[order.fulfillment_state],
    },
  ];
  return (
    <Flex gap={compact ? 2 : "small"} vertical={compact} wrap={!compact}>
      {states.map(({ label, value }) => (
        <Tag key={label} style={{ marginInlineEnd: 0 }}>
          <Text strong>{label}:</Text> {value}
        </Tag>
      ))}
    </Flex>
  );
}

export function IndependentStateAlerts({
  order,
}: {
  order: Pick<
    CommercialOrder | CommercialOrderSummary,
    "collection_state" | "fulfillment_state"
  >;
}) {
  const collectionSatisfied = ["paid", "waived"].includes(
    order.collection_state,
  );
  return (
    <Flex vertical gap="small" role="status" aria-live="polite">
      {order.fulfillment_state === "provisioned" && !collectionSatisfied ? (
        <Alert
          showIcon
          type="warning"
          title="Service is provisioned, but collection is not complete"
          description="Fulfillment does not imply payment. Keep collection follow-up active."
        />
      ) : null}
      {order.collection_state === "paid" &&
      order.fulfillment_state === "not_provisioned" ? (
        <Alert
          showIcon
          type="warning"
          title="Payment is complete, but service is not provisioned"
          description="Collection does not imply fulfillment. Provision or link the promised service."
        />
      ) : null}
    </Flex>
  );
}

export function ExternalLink({
  children,
  href,
}: {
  children: ReactNode;
  href: string;
}) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children} <Icon name="external-link" />
    </a>
  );
}
