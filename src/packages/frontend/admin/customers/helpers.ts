/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import type { CrmActivity, CrmMutationResult } from "@cocalc/util/crm";

type MutationPreview = Extract<CrmMutationResult<unknown>, { preview: true }>;

export function crmMutationContext({
  browserId,
  commit,
  previous,
  reason,
}: {
  browserId: string;
  commit: boolean;
  previous?: MutationPreview;
  reason: string;
}) {
  return {
    browser_id: browserId,
    commit,
    expected_version: previous?.expected_version,
    idempotency_key: previous?.idempotency_key,
    reason,
    source: "admin-ui" as const,
  };
}

export function withActivityOccurredAt<T extends Record<string, unknown>>(
  values: T,
  now: () => Date = () => new Date(),
): T & { occurred_at: string } {
  const occurredAt =
    typeof values.occurred_at === "string" && values.occurred_at.trim()
      ? values.occurred_at
      : now().toISOString();
  return { ...values, occurred_at: occurredAt };
}

function normalizeTimelineSearch(value: unknown): string {
  return `${value ?? ""}`
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function filterCrmActivities(
  activities: readonly CrmActivity[],
  query: string,
): CrmActivity[] {
  const needle = normalizeTimelineSearch(query);
  if (!needle) return [...activities];
  return activities.filter((activity) => {
    const searchable = normalizeTimelineSearch(
      [
        activity.summary,
        activity.details,
        activity.kind,
        activity.source,
        activity.source_id,
        activity.zendesk_ticket_id,
        activity.occurred_at,
      ].join(" "),
    );
    return searchable.includes(needle);
  });
}

export function safeExternalHttpUrl(
  value: string | null | undefined,
): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return;
    if (!url.hostname || url.username || url.password) return;
    return url.toString();
  } catch {
    return;
  }
}

function formatMoney(value: string | number, currency: string): string {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: currency.toUpperCase(),
    maximumFractionDigits: 2,
  }).format(Number(value));
}

/** Add per-currency amounts into a running per-currency total. */
export function addAmountsByCurrency(
  total: Record<string, number>,
  amounts: Record<string, string | number> | undefined,
): Record<string, number> {
  for (const [currency, amount] of Object.entries(amounts ?? {})) {
    total[currency] = (total[currency] ?? 0) + Number(amount);
  }
  return total;
}

/**
 * Format amounts keyed by currency side by side, e.g. "$1,200.00 + £300.00".
 * Amounts in different currencies are never converted or summed.
 */
export function moneyByCurrency(
  amounts: Record<string, string | number> | undefined,
): string {
  const entries = Object.entries(amounts ?? {})
    .filter(([, amount]) => Number(amount) !== 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return formatMoney(0, "usd");
  return entries
    .map(([currency, amount]) => formatMoney(amount, currency))
    .join(" + ");
}
