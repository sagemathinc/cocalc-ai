/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Alerts admins about the Hyperstack account's spend. Hyperstack offers no
// spend cap and bills by invoice, so the site's own bill can only be watched:
// every 15 minutes the seed bay reads the account's balance, last-day cost and
// current per-resource rates, and raises a condition alert while a limit from
// the admin settings, or Hyperstack's own limit, is crossed.
//
// Alerts only: nothing is stopped. Users' VMs are already limited by CoCalc's
// billing; this protects the site's provider bill.

import getLogger from "@cocalc/backend/logger";
import {
  getCredit,
  getLastDayCost,
  getUsageCostHistory,
} from "@cocalc/cloud/hyperstack/client";
import { setHyperstackConfig } from "@cocalc/cloud/hyperstack/config";
import { withSessionAdvisoryLock } from "@cocalc/database/pool";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";
import {
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";

const logger = getLogger("server:cloud:hyperstack-spend-monitor");

export const HYPERSTACK_SPEND_CHECK_INTERVAL_MS = 15 * 60_000;
export const HYPERSTACK_SPEND_ALERT_SUBJECT = "Hyperstack spend";
export const HYPERSTACK_SPEND_ERROR_SUBJECT =
  "Hyperstack spend monitor cannot read billing";
export const REMINDER_MINUTES = 6 * 60;
// A failing read is alerted only once it has lasted this long.
export const READ_ERROR_ALERT_AFTER_MS = 60 * 60_000;
// Alert when the balance is this close (as a fraction) to Hyperstack's limit.
const THRESHOLD_MARGIN = 0.1;
// A billing read that takes longer than this has failed.
export const HYPERSTACK_SPEND_READ_TIMEOUT_MS = 60_000;

export interface HyperstackSpendSnapshot {
  credit: number;
  /** Hyperstack's limit: no new VMs once the balance reaches it */
  threshold?: number;
  can_create_instance: boolean;
  last_day_cost_usd: number;
  burn_rate_usd_per_hour: number;
  /** an active, billed resource reports no rate: the rate may be low */
  unpriced_active?: boolean;
}

/** A billing read that failed, by a fixed class (and the HTTP status, when
 * there is a valid one): never the provider's own text. */
export class HyperstackSpendReadError extends Error {
  constructor(
    readonly kind: string,
    readonly status?: number,
  ) {
    super(`Hyperstack billing: ${kind}`);
  }
}

function unreadable(what: string): never {
  throw new HyperstackSpendReadError(`unreadable ${what}`);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    unreadable(what);
  }
  return value as Record<string, unknown>;
}

const DECIMAL = /^[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/;

/** An amount: a finite number, or a decimal string (an exponent allowed,
 * e.g. "0E-9") that converts to a finite number; never null as 0. */
function amount(value: unknown, what: string): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && DECIMAL.test(value.trim())
        ? Number(value.trim())
        : NaN;
  return Number.isFinite(n) ? n : unreadable(what);
}

/** The spend from the three billing answers, checked: anything missing or
 * malformed throws, so only a valid read can clear an alert. */
export function hyperstackSpendFromBilling({
  credit,
  lastDay,
  usage,
}: {
  credit: unknown;
  lastDay: unknown;
  usage: unknown;
}): HyperstackSpendSnapshot {
  const c = record(credit, "credit");
  const creditUsd = amount(c.credit, "credit");
  const threshold = amount(c.threshold, "threshold");
  if (typeof c.can_create_instance !== "boolean") {
    unreadable("can_create_instance");
  }
  const lastDayCost = amount(
    record(lastDay, "last-day cost").total_cost,
    "last-day cost",
  );
  if (!Array.isArray(usage)) unreadable("usage");
  let perMinute = 0;
  let unpricedActive = false;
  for (const entry of usage) {
    const row = record(entry, "usage row");
    if (typeof row.active !== "boolean") unreadable("usage row");
    if (typeof row.exclude_billing !== "boolean") unreadable("usage row");
    // (only active, billed resources make up the current rate)
    if (!row.active || row.exclude_billing === true) continue;
    if (row.bill_per_minute == null) {
      unpricedActive = true;
      continue;
    }
    const rate = amount(row.bill_per_minute, "usage rate");
    if (rate < 0) unreadable("usage rate");
    perMinute += rate;
  }
  // (a sum or an hourly figure that overflows is no figure)
  if (!Number.isFinite(perMinute) || !Number.isFinite(perMinute * 60)) {
    unreadable("usage rate");
  }
  return {
    credit: creditUsd,
    threshold,
    can_create_instance: c.can_create_instance as boolean,
    last_day_cost_usd: lastDayCost,
    burn_rate_usd_per_hour: perMinute * 60,
    ...(unpricedActive ? { unpriced_active: true } : {}),
  };
}

export interface HyperstackSpendLimits {
  hourly_usd?: number;
  daily_usd?: number;
  balance_usd?: number;
}

function finite(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** A limit from the settings: undefined when empty, 0 or invalid (disabled);
 * a balance limit may be any number, including 0. */
export function hyperstackSpendLimits(settings: {
  hyperstack_spend_alert_hourly_usd?: unknown;
  hyperstack_spend_alert_daily_usd?: unknown;
  hyperstack_spend_alert_balance_usd?: unknown;
}): HyperstackSpendLimits {
  const positive = (value: unknown) => {
    if (`${value ?? ""}`.trim() === "") return undefined;
    const n = finite(value);
    return n != null && n > 0 ? n : undefined;
  };
  const balance =
    `${settings.hyperstack_spend_alert_balance_usd ?? ""}`.trim() === ""
      ? undefined
      : finite(settings.hyperstack_spend_alert_balance_usd);
  return {
    hourly_usd: positive(settings.hyperstack_spend_alert_hourly_usd),
    daily_usd: positive(settings.hyperstack_spend_alert_daily_usd),
    balance_usd: balance,
  };
}

const usd = (value: number) =>
  `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;

/** The crossed limits, as stable lines: they name limits, not the changing
 * current values, so an unchanged condition keeps an unchanged alert body. */
export function hyperstackSpendProblems(
  snapshot: HyperstackSpendSnapshot,
  limits: HyperstackSpendLimits,
): string[] {
  const problems: string[] = [];
  if (!snapshot.can_create_instance) {
    problems.push(
      "Hyperstack is refusing new VMs for this account (can_create_instance is false).",
    );
  } else if (
    snapshot.threshold != null &&
    snapshot.threshold < 0 &&
    snapshot.credit <= snapshot.threshold * (1 - THRESHOLD_MARGIN)
  ) {
    problems.push(
      `The balance is within ${THRESHOLD_MARGIN * 100}% of Hyperstack's limit of ${usd(snapshot.threshold)}; at the limit Hyperstack refuses new VMs.`,
    );
  }
  if (
    limits.hourly_usd != null &&
    snapshot.burn_rate_usd_per_hour > limits.hourly_usd
  ) {
    problems.push(
      `The spend rate is above the limit of ${usd(limits.hourly_usd)}/hour.`,
    );
  }
  if (
    limits.daily_usd != null &&
    snapshot.last_day_cost_usd > limits.daily_usd
  ) {
    problems.push(
      `The last day's cost is above the limit of ${usd(limits.daily_usd)}.`,
    );
  }
  if (limits.balance_usd != null && snapshot.credit < limits.balance_usd) {
    problems.push(
      `The balance is below the limit of ${usd(limits.balance_usd)}.`,
    );
  }
  if (snapshot.unpriced_active) {
    problems.push(
      "Some active resources report no rate, so the spend rate may be understated.",
    );
  }
  return problems;
}

/** An error as a fixed class and, when valid, its HTTP status: a stable
 * text (so an unchanged failure keeps an unchanged alert, and the alert's
 * dedup holds), never the error's own message. */
export function hyperstackSpendErrorText(err: unknown): string {
  const raw = (err as any)?.status ?? (err as any)?.response?.status;
  const status =
    Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : undefined;
  const kind =
    err instanceof HyperstackSpendReadError
      ? err.kind
      : status != null
        ? "HTTP error"
        : "request failed";
  return status != null ? `${kind} (HTTP ${status})` : kind;
}

/** `promise`, or a timeout error after `ms` (the read stops being waited
 * for, so a hung read can't hold the monitor's lock). */
function withinTime<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HyperstackSpendReadError("timed out")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

// The last set of billing reads, until all of them settled.
let outstandingReads: Promise<unknown> | undefined;

/** The account's current spend, read from the Hyperstack billing API. */
export async function readHyperstackSpend(
  apiKey: string,
): Promise<HyperstackSpendSnapshot> {
  // merges into the client's config (only the key; nothing else is reset)
  // at most one set of reads at a time: a read given up on (timed out, or
  // a sibling failed first) may still be running, so no new one starts
  // until all of the last set settled
  if (outstandingReads) {
    throw new HyperstackSpendReadError("previous read still pending");
  }
  setHyperstackConfig({ apiKey });
  const reads = [getCredit(), getLastDayCost(), getUsageCostHistory()] as const;
  const settled = Promise.allSettled(reads);
  outstandingReads = settled;
  void settled.then(() => {
    if (outstandingReads === settled) outstandingReads = undefined;
  });
  const [credit, lastDay, usage] = await withinTime(
    Promise.all(reads),
    HYPERSTACK_SPEND_READ_TIMEOUT_MS,
  );
  return hyperstackSpendFromBilling({ credit, lastDay, usage });
}

// When reads started failing, in this process's memory. This assumes one
// hub process runs the monitor (the seed bay's primary worker). With several
// hub replicas taking the advisory lock in turn, each keeps its own clock:
// the error alert can come late, or (if another replica's success went
// unseen) early. A shared first-failure time would fix that if needed.
let unsuccessfulSince: number | undefined;

/** The error alert's body: the same whatever failed (details are in the
 * log), so a changing failure keeps one alert and its dedup holds. */
export const HYPERSTACK_SPEND_ERROR_BODY =
  "The Hyperstack spend check has not succeeded for over an hour (billing couldn't be read, or the check couldn't run), so the Hyperstack spend alerts are not working. The hub log says why.";

/** One unsuccessful check (a read error, or the lock held elsewhere): one
 * clock for all of them, reset only by a valid read or no key. */
async function checkUnsuccessful(now: number): Promise<void> {
  unsuccessfulSince ??= now;
  if (now - unsuccessfulSince >= READ_ERROR_ALERT_AFTER_MS) {
    await conditionAlert({
      subject: HYPERSTACK_SPEND_ERROR_SUBJECT,
      body: HYPERSTACK_SPEND_ERROR_BODY,
      reminderMinutes: REMINDER_MINUTES,
    });
  }
}

/** One check: alert while a limit is crossed, clear the alert once none is,
 * and alert when billing has been unreadable for an hour. Returns the number
 * of crossed limits, or undefined when not configured or unreadable. */
export async function runHyperstackSpendCheck({
  now = Date.now(),
  read = readHyperstackSpend,
}: {
  now?: number;
  read?: typeof readHyperstackSpend;
} = {}): Promise<number | undefined> {
  const settings = await getServerSettings();
  const apiKey = `${settings.hyperstack_api_key ?? ""}`.trim();
  if (!apiKey) {
    unsuccessfulSince = undefined;
    await conditionCleared(HYPERSTACK_SPEND_ALERT_SUBJECT);
    await conditionCleared(HYPERSTACK_SPEND_ERROR_SUBJECT);
    return undefined;
  }
  let snapshot: HyperstackSpendSnapshot;
  try {
    snapshot = await read(apiKey);
  } catch (err) {
    logger.warn("could not read Hyperstack billing", {
      err: hyperstackSpendErrorText(err),
    });
    await checkUnsuccessful(now);
    return undefined;
  }
  unsuccessfulSince = undefined;
  await conditionCleared(HYPERSTACK_SPEND_ERROR_SUBJECT);
  const problems = hyperstackSpendProblems(
    snapshot,
    hyperstackSpendLimits(settings as any),
  );
  if (!problems.length) {
    await conditionCleared(HYPERSTACK_SPEND_ALERT_SUBJECT);
    return 0;
  }
  await conditionAlert({
    subject: HYPERSTACK_SPEND_ALERT_SUBJECT,
    body: [
      ...problems.map((line) => `- ${line}`),
      "",
      "See the Hyperstack console (billing) for current amounts. The limits are in Admin → Site Settings → Compute / Managed VMs → Hyperstack.",
    ].join("\n"),
    reminderMinutes: REMINDER_MINUTES,
  });
  return problems.length;
}

let started = false;

/** Whether this bay runs the monitor: the Hyperstack account and the admin
 * settings are site-wide, so exactly one bay (the seed bay) watches them. */
export function runsHyperstackSpendMonitor(): boolean {
  return getConfiguredBayId() === getConfiguredClusterSeedBayId();
}

// When the check last couldn't run because another process held its lock.

/** One run under the lock. A lock held elsewhere for longer than a read may
 * fail is alerted like an unreadable bill: a hung check elsewhere must not
 * silence the monitor. */
export async function runHyperstackSpendMonitorOnce(
  now = Date.now(),
): Promise<void> {
  try {
    // several hubs of the seed bay: one check at a time
    const ran = await withSessionAdvisoryLock({
      lockKey: "hyperstack_spend_monitor",
      fn: async () => {
        const problems = await runHyperstackSpendCheck({ now });
        if (problems) {
          logger.warn("Hyperstack spend is above a limit", { problems });
        }
        return true as const;
      },
    });
    // (the check ran: it kept its own clock, reset only by a valid read)
    if (ran) return;
    logger.warn(
      "Hyperstack spend check skipped: another process holds its lock",
    );
    await checkUnsuccessful(now);
  } catch (err) {
    logger.warn("Hyperstack spend check failed", {
      err: hyperstackSpendErrorText(err),
    });
  }
}

/** Tests only. */
export function resetHyperstackSpendMonitorState(): void {
  unsuccessfulSince = undefined;
  outstandingReads = undefined;
  started = false;
}

export function startHyperstackSpendMonitor(): void {
  if (started || !runsHyperstackSpendMonitor()) return;
  started = true;
  const run = () => runHyperstackSpendMonitorOnce();
  void run();
  const timer = setInterval(
    () => void run(),
    HYPERSTACK_SPEND_CHECK_INTERVAL_MS,
  );
  timer.unref();
}
