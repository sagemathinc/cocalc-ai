/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import type {
  CrmActivity,
  CrmAmountsByCurrency,
  CrmMutationResult,
} from "@cocalc/util/crm";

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

// A per-currency map, or a legacy scalar amount (older hubs sent a single
// decimal string, which was always USD).
type AmountsInput =
  | Record<string, string | number>
  | string
  | number
  | null
  | undefined;

function normalizeAmounts(
  amounts: AmountsInput,
): Record<string, string | number> {
  if (amounts == null) return {};
  if (typeof amounts === "string" || typeof amounts === "number") {
    return { usd: amounts };
  }
  return amounts;
}

/** Add per-currency amounts into a running per-currency total. */
export function addAmountsByCurrency(
  total: Record<string, number>,
  amounts: AmountsInput,
): Record<string, number> {
  for (const [currency, amount] of Object.entries(normalizeAmounts(amounts))) {
    total[currency] = (total[currency] ?? 0) + Number(amount);
  }
  return total;
}

/**
 * Format amounts keyed by currency side by side, e.g. "$1,200.00 + £300.00".
 * Amounts in different currencies are never converted or summed. A legacy
 * scalar amount is treated as USD.
 */
export function moneyByCurrency(amounts: AmountsInput): string {
  const entries = Object.entries(normalizeAmounts(amounts))
    .filter(([, amount]) => Number(amount) !== 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return formatMoney(0, "usd");
  return entries
    .map(([currency, amount]) => formatMoney(amount, currency))
    .join(" + ");
}

/**
 * Outstanding receivables per currency. Prefers the per-currency field and
 * falls back to the legacy USD-only scalar sent by older hubs during a
 * rolling upgrade.
 */
export function outstandingByCurrency(x: {
  outstanding_receivables?: string | CrmAmountsByCurrency | null;
  outstanding_receivables_by_currency?: CrmAmountsByCurrency | null;
}): Record<string, string | number> {
  return normalizeAmounts(
    x.outstanding_receivables_by_currency ?? x.outstanding_receivables,
  );
}

/**
 * Historical spend totalled per currency over all years. Prefers the
 * per-currency field and falls back to the legacy USD-only year map.
 */
export function spendByCurrency(metrics: {
  commercial_spend_by_year?: Record<string, string | CrmAmountsByCurrency>;
  commercial_spend_by_year_by_currency?: Record<string, CrmAmountsByCurrency>;
}): Record<string, number> {
  const byYear =
    metrics.commercial_spend_by_year_by_currency ??
    metrics.commercial_spend_by_year ??
    {};
  return Object.values(byYear).reduce<Record<string, number>>(
    (sum, amounts) => addAmountsByCurrency(sum, amounts),
    {},
  );
}
