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
const REMINDER_MINUTES = 6 * 60;
// A failing read is alerted only once it has lasted this long.
const READ_ERROR_ALERT_AFTER_MS = 60 * 60_000;
// Alert when the balance is this close (as a fraction) to Hyperstack's limit.
const THRESHOLD_MARGIN = 0.1;

export interface HyperstackSpendSnapshot {
  credit: number;
  /** Hyperstack's limit: no new VMs once the balance reaches it */
  threshold?: number;
  can_create_instance: boolean;
  last_day_cost_usd: number;
  burn_rate_usd_per_hour: number;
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
  return problems;
}

/** An error as safe text: the HTTP status and a short message only. A client
 * error can carry the request (and so the API key header) or a raw body. */
export function hyperstackSpendErrorText(err: unknown): string {
  const status = (err as any)?.response?.status ?? (err as any)?.status;
  const raw = `${(err as any)?.message ?? err ?? "unknown error"}`;
  const message = raw
    .split("\n")[0]
    // anything that looks like a credential or header dump
    .replace(/api[_-]?key\S*/gi, "[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]")
    .slice(0, 160);
  return status ? `HTTP ${status}: ${message}` : message;
}

/** The account's current spend, read from the Hyperstack billing API. */
export async function readHyperstackSpend(
  apiKey: string,
): Promise<HyperstackSpendSnapshot> {
  // merges into the client's config (only the key; nothing else is reset)
  setHyperstackConfig({ apiKey });
  const [credit, lastDay, usage] = await Promise.all([
    getCredit(),
    getLastDayCost(),
    getUsageCostHistory(),
  ]);
  const burnPerMinute = (usage ?? [])
    .filter((row) => row?.active)
    .reduce((total, row) => total + (finite(row.bill_per_minute) ?? 0), 0);
  return {
    credit: finite(credit?.credit) ?? 0,
    threshold: finite((credit as any)?.threshold),
    can_create_instance: (credit as any)?.can_create_instance !== false,
    last_day_cost_usd: finite(lastDay?.total_cost) ?? 0,
    burn_rate_usd_per_hour: burnPerMinute * 60,
  };
}

// When reads started failing, in this process's memory. This assumes one
// hub process runs the monitor (the seed bay's primary worker). With several
// hub replicas taking the advisory lock in turn, each keeps its own clock:
// the error alert can come late, or (if another replica's success went
// unseen) early. A shared first-failure time would fix that if needed.
let readFailingSince: number | undefined;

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
    readFailingSince = undefined;
    await conditionCleared(HYPERSTACK_SPEND_ALERT_SUBJECT);
    await conditionCleared(HYPERSTACK_SPEND_ERROR_SUBJECT);
    return undefined;
  }
  let snapshot: HyperstackSpendSnapshot;
  try {
    snapshot = await read(apiKey);
  } catch (err) {
    const text = hyperstackSpendErrorText(err);
    readFailingSince ??= now;
    logger.warn("could not read Hyperstack billing", { err: text });
    if (now - readFailingSince >= READ_ERROR_ALERT_AFTER_MS) {
      await conditionAlert({
        subject: HYPERSTACK_SPEND_ERROR_SUBJECT,
        body: [
          "The Hyperstack billing API has failed for over an hour, so the Hyperstack spend alerts are not working.",
          `Last error: ${text}`,
        ].join("\n"),
        reminderMinutes: REMINDER_MINUTES,
      });
    }
    return undefined;
  }
  readFailingSince = undefined;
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

export function startHyperstackSpendMonitor(): void {
  if (started || !runsHyperstackSpendMonitor()) return;
  started = true;
  const run = async () => {
    try {
      // several hubs of the seed bay: one check at a time
      await withSessionAdvisoryLock({
        lockKey: "hyperstack_spend_monitor",
        fn: async () => {
          const problems = await runHyperstackSpendCheck();
          if (problems) {
            logger.warn("Hyperstack spend is above a limit", { problems });
          }
        },
      });
    } catch (err) {
      logger.warn("Hyperstack spend check failed", {
        err: hyperstackSpendErrorText(err),
      });
    }
  };
  void run();
  const timer = setInterval(
    () => void run(),
    HYPERSTACK_SPEND_CHECK_INTERVAL_MS,
  );
  timer.unref();
}
