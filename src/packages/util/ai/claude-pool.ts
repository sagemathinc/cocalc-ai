/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Auto (the subscription pool): which of an account's Claude subscriptions
// pays for the next turn, from the limits Claude last reported for each.
// Utilization is a fraction of a window's limit (1 = reached), as stored in
// the claude_usage credential metadata.

import {
  CLAUDE_USAGE_METADATA_KEY,
  parseClaudeRateLimitSnapshot,
  type ClaudeRateLimitSnapshot,
} from "./claude-usage";

/** Credential metadata: true when the owner took it out of the pool. */
export const CLAUDE_POOL_EXCLUDED_METADATA_KEY = "claude_pool_excluded";
/** Credential metadata: { until: ISO time } after a turn hit its limit. */
export const CLAUDE_POOL_LIMITED_METADATA_KEY = "claude_pool_limited";
/** Credential metadata: a ClaudeRefusedMark after Claude refused its sign-in.
 * It names the sign-in refused (CLAUDE_SIGN_IN_METADATA_KEY), so reconnecting
 * ends it by itself (claudeRefusedMark). */
export const CLAUDE_POOL_REFUSED_METADATA_KEY = "claude_pool_refused";
/** Credential metadata: when it was last connected or reconnected (ISO). */
export const CLAUDE_SIGN_IN_METADATA_KEY = "verified_at";
/** Credential metadata: { samples: number[] }, recent per-turn 5-hour usage. */
export const CLAUDE_TURN_COSTS_METADATA_KEY = "claude_turn_costs";
/** Credential metadata: turns running on it now, by an opaque turn key:
 * { [turn]: { amount, expires } } (expires in ms). */
export const CLAUDE_POOL_RESERVATIONS_METADATA_KEY = "claude_pool_reservations";
const MAX_RESERVATIONS = 100;
/** Credential metadata: recent weekly-usage readings, oldest first:
 * [{ at (ms), week (utilization), resets_at (s) }], so the forecast can use
 * the recent rate. Appended by Auto's picks, which see every member. */
export const CLAUDE_USAGE_HISTORY_METADATA_KEY = "claude_usage_history";

const MINUTE_MS = 60_000;
const HOUR_MS = 3600_000;
/** A refused subscription is tried again by one turn after this long, then
 * after 3 times as long each time, at most a day: a passing fault at Claude
 * refuses good sign-ins too, and nothing else would bring them back. */
export const CLAUDE_REFUSED_RETRY_MS = 10 * MINUTE_MS;
const CLAUDE_REFUSED_RETRY_MAX_MS = 24 * HOUR_MS;
/** How long the turn that tries it has it to itself. */
export const CLAUDE_REFUSED_TRIAL_MS = 10 * MINUTE_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;

export const MAX_TURN_COST_SAMPLES = 50;
// Before there is enough data: a typical turn, and a heavy one.
export const DEFAULT_TURN_COST = 0.02;
export const DEFAULT_HEAVY_TURN_COST = 0.1;
const MIN_TURN_COST_SAMPLES = 5;
const MAX_TURN_COST = 0.5;
// Keep the thread's subscription unless another scores this much better:
// moving makes the next turn reread the whole conversation uncached (Claude's
// prompt cache is per account), which costs agents that take many small
// turns far more than spreading usage gains. A subscription that can no
// longer take a turn is left regardless.
const STICKY_FACTOR = 3;
// Running turns count against a subscription for at most this long.
export const CLAUDE_POOL_RESERVATION_MS = 10 * 60_000;

function isSample(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

/** Revalidate stored per-turn samples. */
export function parseTurnCostSamples(value: unknown): number[] {
  const samples = (value as { samples?: unknown } | undefined)?.samples;
  if (!Array.isArray(samples)) return [];
  return samples.filter(isSample).slice(-MAX_TURN_COST_SAMPLES);
}

/** The stored value after adding new samples (the newest are kept). */
export function appendTurnCostSamples(
  value: unknown,
  add: number[],
): { samples: number[] } {
  return {
    samples: [...parseTurnCostSamples(value), ...add.filter(isSample)].slice(
      -MAX_TURN_COST_SAMPLES,
    ),
  };
}

export type ClaudePoolReservations = Record<
  string,
  { amount: number; expires: number }
>;

/** The stored reservations still in effect (expired and invalid dropped). */
export function parseClaudePoolReservations(
  value: unknown,
  now = Date.now(),
): ClaudePoolReservations {
  const result: ClaudePoolReservations = {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    return result;
  const entries = Object.entries(value as Record<string, any>)
    .filter(
      ([key, r]) =>
        /^[a-f0-9]{1,64}$/.test(key) &&
        isSample(r?.amount) &&
        typeof r?.expires === "number" &&
        r.expires > now &&
        r.expires <= now + 24 * HOUR_MS,
    )
    .sort(([, a], [, b]) => b.expires - a.expires)
    .slice(0, MAX_RESERVATIONS);
  for (const [key, r] of entries)
    result[key] = { amount: r.amount, expires: r.expires };
  return result;
}

export function claudePoolReservedAmount(
  reservations: ClaudePoolReservations,
): number {
  return Object.values(reservations).reduce((sum, r) => sum + r.amount, 0);
}

export interface ClaudeUsageReading {
  at: number;
  week: number;
  resets_at: number;
}

// At most one reading per this long, kept this long (about 5 KB).
const USAGE_HISTORY_SPACING_MS = 30 * 60_000;
const USAGE_HISTORY_KEEP_MS = 48 * HOUR_MS;
const MAX_USAGE_HISTORY = 120;

export function parseClaudeUsageHistory(value: unknown): ClaudeUsageReading[] {
  if (!Array.isArray(value)) return [];
  const ok = (x: unknown) => typeof x === "number" && Number.isFinite(x);
  return value
    .filter(
      (r) =>
        r &&
        ok(r.at) &&
        r.at > 0 &&
        ok(r.week) &&
        r.week >= 0 &&
        r.week <= 2 &&
        ok(r.resets_at) &&
        r.resets_at > 0,
    )
    .map(({ at, week, resets_at }) => ({ at, week, resets_at }))
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_USAGE_HISTORY);
}

/**
 * The history with the latest weekly reading added (when it is newer than
 * the last one and far enough from it, or the week reset) and old readings
 * dropped; undefined when that changes nothing.
 */
export function appendClaudeUsageHistory(
  stored: unknown,
  usage: ClaudeRateLimitSnapshot | undefined,
  now = Date.now(),
): ClaudeUsageReading[] | undefined {
  const parsed = parseClaudeUsageHistory(stored);
  const history = parsed.filter((r) => r.at > now - USAGE_HISTORY_KEEP_MS);
  const week = usage?.windows.seven_day;
  const at = usage ? Date.parse(usage.observed_at) : NaN;
  const last = history[history.length - 1];
  if (
    week &&
    Number.isFinite(at) &&
    at <= now + 60_000 &&
    at > now - USAGE_HISTORY_KEEP_MS &&
    (!last ||
      (at > last.at &&
        (at - last.at >= USAGE_HISTORY_SPACING_MS ||
          week.resets_at !== last.resets_at)))
  ) {
    history.push({ at, week: week.utilization, resets_at: week.resets_at });
  }
  const next = history.slice(-MAX_USAGE_HISTORY);
  if (next.length === 0 && stored == null) return undefined;
  return JSON.stringify(next) === JSON.stringify(stored ?? null)
    ? undefined
    : next;
}

export interface ClaudeTurnCostEstimate {
  /** Average share of a 5-hour limit one turn uses: what a turn reserves. */
  typical: number;
  /** 95th percentile: a subscription is used only if such a turn fits. */
  heavy: number;
  samples: number;
}

/**
 * The 5-hour share of a typical and a heavy turn, from observed turns. With
 * too few observations, defaults (raised to the largest turn seen).
 */
export function claudeTurnCostEstimate(
  samples: number[],
): ClaudeTurnCostEstimate {
  const valid = samples.filter(isSample);
  const clamp = (x: number) => Math.min(MAX_TURN_COST, Math.max(0.005, x));
  if (valid.length < MIN_TURN_COST_SAMPLES) {
    return {
      typical: DEFAULT_TURN_COST,
      heavy: clamp(Math.max(DEFAULT_HEAVY_TURN_COST, ...valid)),
      samples: valid.length,
    };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, x) => sum + x, 0) / sorted.length;
  // Nearest-rank percentile.
  const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
  const typical = clamp(mean);
  return {
    typical,
    heavy: Math.max(typical, clamp(p95)),
    samples: valid.length,
  };
}

/** Its current sign-in, as the refused mark names it. */
export function claudeSignIn(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  const value = metadata?.[CLAUDE_SIGN_IN_METADATA_KEY];
  return typeof value === "string" ? value : null;
}

export interface ClaudeRefusedMark {
  /** When Claude last refused it (ISO). */
  at: string;
  /** When Claude first refused this sign-in (ISO). */
  since: string;
  /** The sign-in refused: claudeSignIn then. */
  sign_in: string | null;
  /** Times it was refused, counting only the first turn and the retries. */
  tries: number;
  /** The conversation that tries it again now, until then (ISO). */
  trial?: { turn: string; until: string };
}

/**
 * The mark, while it stands: Claude refused this subscription's sign-in, and
 * it was neither reconnected since nor did Claude report its limits since (a
 * turn on it worked, so the sign-in is good).
 */
export function claudeRefusedMark(
  metadata: Record<string, unknown> | null | undefined,
): ClaudeRefusedMark | undefined {
  const mark = metadata?.[CLAUDE_POOL_REFUSED_METADATA_KEY] as
    | Partial<Record<keyof ClaudeRefusedMark, any>>
    | null
    | undefined;
  const at = typeof mark?.at === "string" ? Date.parse(mark.at) : NaN;
  if (!Number.isFinite(at)) return;
  if ((mark!.sign_in ?? null) !== claudeSignIn(metadata)) return;
  const usage = metadata?.[CLAUDE_USAGE_METADATA_KEY] as
    | { observed_at?: unknown }
    | null
    | undefined;
  const observed =
    typeof usage?.observed_at === "string"
      ? Date.parse(usage.observed_at)
      : NaN;
  if (observed > at) return;
  const { since, tries, trial } = mark!;
  return {
    at: mark!.at,
    since:
      typeof since === "string" && Number.isFinite(Date.parse(since))
        ? since
        : mark!.at,
    sign_in: mark!.sign_in ?? null,
    tries: Number.isInteger(tries) && tries > 0 ? tries : 1,
    ...(typeof trial?.turn === "string" && typeof trial?.until === "string"
      ? { trial: { turn: trial.turn, until: trial.until } }
      : {}),
  };
}

export function claudeSignInRefused(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return claudeRefusedMark(metadata) != null;
}

/** How long to wait after it was refused this many times. */
export function claudeRefusedRetryMs(tries: number): number {
  return Math.min(
    CLAUDE_REFUSED_RETRY_MAX_MS,
    CLAUDE_REFUSED_RETRY_MS * 3 ** (tries - 1),
  );
}

/** When a turn of this conversation may try it again: at once if it is the
 * one trying it, and not while another one is. */
export function claudeRefusedRetryAt(
  mark: ClaudeRefusedMark,
  turn: string,
  now = Date.now(),
): number {
  const until = mark.trial ? Date.parse(mark.trial.until) : NaN;
  if (until > now) return mark.trial!.turn === turn ? now : until;
  return Date.parse(mark.at) + claudeRefusedRetryMs(mark.tries);
}

export interface ClaudePoolMember {
  credential_id: string;
  usage?: ClaudeRateLimitSnapshot;
  /** A turn hit this subscription's limit; unusable until then (ms). */
  limited_until?: number;
  /** Claude refused its sign-in: not usable until it is reconnected. */
  refused?: boolean;
  /** For a pick instead of `refused`: when one turn may try it again (ms). */
  retry_at?: number;
  /** Usage reserved by turns running on it now. */
  reserved?: number;
  /** Recent weekly readings (CLAUDE_USAGE_HISTORY_METADATA_KEY). */
  history?: ClaudeUsageReading[];
}

/** A member as stored on its credential. */
export function claudePoolMemberFromMetadata(
  credential_id: string,
  metadata: Record<string, unknown> | null | undefined,
  now = Date.now(),
): ClaudePoolMember {
  const usage = parseClaudeRateLimitSnapshot(
    metadata?.[CLAUDE_USAGE_METADATA_KEY],
    now,
  );
  const limited = metadata?.[CLAUDE_POOL_LIMITED_METADATA_KEY] as
    | { until?: unknown }
    | undefined;
  const until =
    typeof limited?.until === "string" ? Date.parse(limited.until) : NaN;
  const history = parseClaudeUsageHistory(
    metadata?.[CLAUDE_USAGE_HISTORY_METADATA_KEY],
  );
  return {
    credential_id,
    ...(usage ? { usage } : {}),
    ...(Number.isFinite(until) && until > now ? { limited_until: until } : {}),
    ...(claudeSignInRefused(metadata) ? { refused: true } : {}),
    ...(history.length ? { history } : {}),
  };
}

export interface ClaudePoolWindows {
  five: number;
  fiveResetsAt?: number;
  week: number;
  weekResetsAt?: number;
}

/**
 * Current utilization: a window whose reset has passed is at 0, known for
 * certain however old the report. A subscription never reported is unused.
 */
export function claudePoolWindows(
  member: ClaudePoolMember,
  now = Date.now(),
): ClaudePoolWindows {
  const reading = (key: "five_hour" | "seven_day") => {
    const window = member.usage?.windows[key];
    if (!window) return { utilization: 0 };
    const resetsAt = window.resets_at * 1000;
    return resetsAt <= now
      ? { utilization: 0 }
      : { utilization: window.utilization, resetsAt };
  };
  const five = reading("five_hour");
  const week = reading("seven_day");
  return {
    five: five.utilization,
    ...(five.resetsAt ? { fiveResetsAt: five.resetsAt } : {}),
    week: week.utilization,
    ...(week.resetsAt ? { weekResetsAt: week.resetsAt } : {}),
  };
}

/** When the member could take a heavy turn (now if it can). */
export function claudePoolAvailableAt(
  member: ClaudePoolMember,
  cost: ClaudeTurnCostEstimate,
  now = Date.now(),
): number {
  // Only a person can change that, so there is no time to wait for.
  if (member.refused) return Infinity;
  const w = claudePoolWindows(member, now);
  let at = Math.max(now, member.retry_at ?? now);
  if (member.limited_until && member.limited_until > now)
    at = Math.max(at, member.limited_until);
  if (w.week + cost.typical >= 1)
    at = Math.max(at, w.weekResetsAt ?? now + WEEK_MS);
  if (w.five + cost.heavy > 1)
    at = Math.max(at, w.fiveResetsAt ?? now + FIVE_HOURS_MS);
  else if (w.five + (member.reserved ?? 0) + cost.heavy > 1)
    // Only running turns are in the way; they end or expire soon.
    at = Math.max(at, now + CLAUDE_POOL_RESERVATION_MS);
  return at;
}

/**
 * The weekly capacity that would otherwise expire unused, per hour until the
 * week resets, weighted by 5-hour headroom. Higher is better.
 */
export function claudePoolScore(
  member: ClaudePoolMember,
  now = Date.now(),
): number {
  const w = claudePoolWindows(member, now);
  const untilReset = Math.max(HOUR_MS, (w.weekResetsAt ?? now + WEEK_MS) - now);
  return ((1 - w.week) / (untilReset / HOUR_MS)) * (1 - w.five);
}

export type ClaudePoolPick =
  | { credential_id: string }
  /** Nothing can take a turn now: the earliest time one can, and which one
   * (none if the pool is empty, or every member needs reconnecting). */
  | { hold_until?: number; next_credential_id?: string };

/**
 * The subscription for the next turn: eligible if a heavy turn still fits
 * its 5-hour window and a typical one its week; the best scoring one, but
 * the thread's current one while it is eligible and not much worse.
 */
export function pickClaudePoolCredential({
  members,
  cost,
  current,
  now = Date.now(),
}: {
  members: ClaudePoolMember[];
  cost: ClaudeTurnCostEstimate;
  current?: string;
  now?: number;
}): ClaudePoolPick {
  members = members.filter((member) => !member.refused);
  if (members.length === 0) return {};
  const eligible = members
    .filter((member) => claudePoolAvailableAt(member, cost, now) <= now)
    .map((member) => ({ member, score: claudePoolScore(member, now) }));
  if (eligible.length === 0) {
    const next = members
      .map((member) => ({
        member,
        at: claudePoolAvailableAt(member, cost, now),
      }))
      .reduce((a, b) => (b.at < a.at ? b : a));
    return {
      hold_until: next.at,
      next_credential_id: next.member.credential_id,
    };
  }
  // Ties go to the earlier member, so the choice is deterministic.
  const best = eligible.reduce((a, b) => (b.score > a.score ? b : a));
  const kept = eligible.find((x) => x.member.credential_id === current);
  if (kept && !(best.score > STICKY_FACTOR * kept.score))
    return { credential_id: kept.member.credential_id };
  return { credential_id: best.member.credential_id };
}

export interface ClaudePoolForecast {
  members: number;
  /** Weekly limits left, summed (1 = one subscription's whole week). */
  remaining: number;
  /** Weekly limits used per hour: over the recent readings (`recent`), or
   * before there are enough of them, each current week's average (`week`,
   * which overstates it when weeks are staggered and turns concentrate on
   * a few subscriptions). */
  ratePerHour: number;
  rateFrom?: "recent" | "week";
  /** For `recent`: how many hours the rate is measured over (at most a day). */
  rateHours?: number;
  /** When every subscription would be at its weekly limit at that rate;
   * absent if not within a week. */
  runsOutAt?: number;
  /** The highest steady rate (weekly limits per hour) that does not run out
   * within a week: what the subscriptions can sustain, counting the room
   * each loses unused at its reset and the resets on the way. */
  maxRatePerHour?: number;
  /** Of those with weekly room left, the soonest to reset: where unused room
   * is lost first. About weekly room only; Auto's next pick also weighs
   * five-hour room, limits and the agent's current subscription
   * (pickClaudePoolCredential), so it may be another. */
  useFirst?: { credential_id: string; left: number; resetsAt: number };
}

// A week's rate means little before this much of it has passed.
const MIN_RATE_ELAPSED_MS = 12 * HOUR_MS;
// The recent rate: weekly usage over this much time, once readings cover at
// least the minimum.
const RECENT_RATE_MS = 24 * HOUR_MS;
const MIN_RECENT_RATE_MS = 2 * HOUR_MS;

/**
 * Weekly limits used per hour across the members over a common recent
 * window: the last RECENT_RATE_MS, or less when some member's readings
 * (with its latest report) start later, since its usage before them is
 * unknown. Each member's increases from the window's start are added (a
 * week that reset counts from zero; the reading interval across the start
 * counts in proportion). Members with a single reading say nothing and are
 * left out. Undefined until the window covers MIN_RECENT_RATE_MS.
 */
export function claudePoolRecentRate(
  members: ClaudePoolMember[],
  now = Date.now(),
): { ratePerHour: number; hours: number } | undefined {
  const series: ClaudeUsageReading[][] = [];
  for (const member of members) {
    const points = [...(member.history ?? [])];
    const week = member.usage?.windows.seven_day;
    const observed = member.usage ? Date.parse(member.usage.observed_at) : NaN;
    if (
      week &&
      Number.isFinite(observed) &&
      observed <= now &&
      (points.length === 0 || observed > points[points.length - 1].at)
    )
      points.push({
        at: observed,
        week: week.utilization,
        resets_at: week.resets_at,
      });
    if (points.length >= 2) series.push(points);
  }
  if (series.length === 0) return;
  const from = Math.max(
    now - RECENT_RATE_MS,
    ...series.map((points) => points[0].at),
  );
  const span = now - from;
  if (!(span >= MIN_RECENT_RATE_MS)) return;
  let used = 0;
  for (const points of series) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (b.at <= from) continue;
      const reset = a.resets_at !== b.resets_at;
      const added = reset ? b.week : Math.max(0, b.week - a.week);
      // Only the part of this interval inside the window. After a reset,
      // the new week's usage accrued from the reset on.
      const accrual = reset
        ? Math.min(b.at, Math.max(a.at, a.resets_at * 1000))
        : a.at;
      const share =
        accrual >= from ? 1 : (b.at - from) / Math.max(1, b.at - accrual);
      used += added * share;
    }
  }
  return { ratePerHour: used / (span / HOUR_MS), hours: span / HOUR_MS };
}

type PoolState = { left: number; resetsAt?: number };

/**
 * When pooled use at `ratePerHour` (weekly limits per hour) runs out before
 * `horizon`: turns spend the capacity that resets soonest first (as Auto
 * does), and each subscription is full again when its week resets.
 */
function poolRunsOutAt(
  initial: PoolState[],
  ratePerHour: number,
  now: number,
  horizon: number,
): number | undefined {
  const state = initial.map((s) => ({ ...s }));
  const rate = ratePerHour / HOUR_MS;
  let t = now;
  while (t < horizon) {
    const open = state
      .filter((s) => s.left > 1e-9)
      .sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
    const nextReset = Math.min(
      ...state
        .filter((s) => s.resetsAt != null && s.left < 1)
        .map((s) => s.resetsAt!),
    );
    if (!open) return t;
    const exhaustAt = t + open.left / rate;
    const next = Math.min(exhaustAt, nextReset, horizon);
    open.left = Math.max(0, open.left - (next - t) * rate);
    t = next;
    for (const s of state) {
      if (s.resetsAt != null && s.resetsAt <= t) {
        s.left = 1;
        s.resetsAt += WEEK_MS;
      }
    }
  }
  return undefined;
}

/**
 * When the pool runs out at the recent rate (see poolRunsOutAt), and the
 * highest steady rate that lasts a week. A linear estimate.
 */
export function claudePoolForecast(
  members: ClaudePoolMember[],
  now = Date.now(),
): ClaudePoolForecast {
  // Room on a subscription that Claude refuses is no use.
  members = members.filter((member) => !member.refused);
  const recent = claudePoolRecentRate(members, now);
  let ratePerHour = 0;
  const state: (PoolState & { credential_id: string })[] = members.map(
    (member) => {
      const w = claudePoolWindows(member, now);
      const week = member.usage?.windows.seven_day;
      if (!recent && w.weekResetsAt && week) {
        const observed = Date.parse(member.usage!.observed_at);
        const elapsed = observed - (w.weekResetsAt - WEEK_MS);
        ratePerHour +=
          week.utilization / (Math.max(MIN_RATE_ELAPSED_MS, elapsed) / HOUR_MS);
      }
      return {
        credential_id: member.credential_id,
        left: 1 - w.week,
        resetsAt: w.weekResetsAt,
      };
    },
  );
  const remaining = state.reduce((sum, s) => sum + s.left, 0);
  if (recent) ratePerHour = recent.ratePerHour;
  const result: ClaudePoolForecast = {
    members: members.length,
    remaining,
    ratePerHour,
    ...(members.length ? { rateFrom: recent ? "recent" : "week" } : {}),
    ...(recent ? { rateHours: recent.hours } : {}),
  };
  if (members.length === 0) return result;
  const horizon = now + WEEK_MS;
  // A subscription with no known reset (its week has not started, or its
  // reading is from before the last reset) counts as full and, to stay on
  // the safe side, as not resetting again within the week.
  const known = state.filter((s) => s.resetsAt != null);
  {
    // Upper bound: everything left plus every reset within the week, spent
    // at once; the answer is found by bisection between 0 and that.
    let lo = 0;
    let hi = (remaining + members.length) / (WEEK_MS / HOUR_MS);
    if (poolRunsOutAt(state, hi, now, horizon) == null) lo = hi;
    for (let i = 0; i < 40 && hi - lo > 1e-7; i++) {
      const mid = (lo + hi) / 2;
      if (poolRunsOutAt(state, mid, now, horizon) == null) lo = mid;
      else hi = mid;
    }
    result.maxRatePerHour = lo;
    const first = known
      .filter((s) => s.left > 0.005)
      .sort((a, b) => a.resetsAt! - b.resetsAt!)[0];
    if (first)
      result.useFirst = {
        credential_id: first.credential_id,
        left: first.left,
        resetsAt: first.resetsAt!,
      };
  }
  if (!(ratePerHour > 0)) return result;
  const runsOutAt = poolRunsOutAt(state, ratePerHour, now, horizon);
  if (runsOutAt != null) result.runsOutAt = runsOutAt;
  return result;
}
