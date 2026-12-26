import {
  CLAUDE_POOL_RESERVATION_MS,
  DEFAULT_HEAVY_TURN_COST,
  DEFAULT_TURN_COST,
  appendClaudeUsageHistory,
  appendTurnCostSamples,
  claudePoolForecast,
  claudePoolRecentRate,
  CLAUDE_USAGE_HISTORY_METADATA_KEY,
  parseClaudeUsageHistory,
  claudePoolMemberFromMetadata,
  claudePoolWindows,
  claudePoolAvailableAt,
  claudeRefusedMark,
  claudeRefusedRetryAt,
  claudeSignInRefused,
  claudeTurnCostEstimate,
  claudePoolReservedAmount,
  parseClaudePoolReservations,
  parseTurnCostSamples,
  pickClaudePoolCredential,
  type ClaudePoolMember,
} from "./claude-pool";

const now = Date.parse("2026-10-02T12:00:00Z");
const HOUR = 3600_000;
const sec = (ms: number) => Math.round(ms / 1000);

function member(
  id: string,
  {
    five = 0,
    fiveResetsIn = 2 * HOUR,
    week = 0,
    weekResetsIn = 72 * HOUR,
    observedAgo = 0,
    ...rest
  }: Partial<ClaudePoolMember> & {
    five?: number;
    fiveResetsIn?: number;
    week?: number;
    weekResetsIn?: number;
    observedAgo?: number;
  } = {},
): ClaudePoolMember {
  return {
    credential_id: id,
    usage: {
      observed_at: new Date(now - observedAgo).toISOString(),
      windows: {
        five_hour: { utilization: five, resets_at: sec(now + fiveResetsIn) },
        seven_day: { utilization: week, resets_at: sec(now + weekResetsIn) },
      },
    },
    ...rest,
  };
}

const cost = { typical: 0.02, heavy: 0.1, samples: 0 };

describe("turn cost estimate", () => {
  it("uses defaults until there are enough turns, raised to the largest seen", () => {
    expect(claudeTurnCostEstimate([])).toEqual({
      typical: DEFAULT_TURN_COST,
      heavy: DEFAULT_HEAVY_TURN_COST,
      samples: 0,
    });
    expect(claudeTurnCostEstimate([0.01, 0.3]).heavy).toBe(0.3);
  });

  it("is the mean and the 95th percentile of observed turns", () => {
    const samples = Array.from({ length: 20 }, (_, i) => (i + 1) / 100);
    const estimate = claudeTurnCostEstimate(samples);
    expect(estimate.typical).toBeCloseTo(0.105);
    expect(estimate.heavy).toBe(0.19);
    expect(estimate.samples).toBe(20);
  });

  it("keeps only valid, recent samples", () => {
    expect(parseTurnCostSamples({ samples: [0.1, -1, 2, "x", 0.2] })).toEqual([
      0.1, 0.2,
    ]);
    const many = appendTurnCostSamples({ samples: Array(50).fill(0.01) }, [
      0.5,
      NaN,
    ]);
    expect(many.samples).toHaveLength(50);
    expect(many.samples.at(-1)).toBe(0.5);
  });
});

describe("pool windows", () => {
  it("treats a window whose reset has passed as unused", () => {
    const stale = member("a", {
      five: 0.99,
      fiveResetsIn: -HOUR,
      week: 0.5,
      observedAgo: 3 * HOUR,
    });
    expect(claudePoolWindows(stale, now)).toMatchObject({ five: 0, week: 0.5 });
  });

  it("reads limits and the limited marker from credential metadata", () => {
    const m = claudePoolMemberFromMetadata(
      "a",
      {
        claude_usage: member("a", { five: 0.4 }).usage,
        claude_pool_limited: { until: new Date(now + HOUR).toISOString() },
      },
      now,
    );
    expect(m.limited_until).toBe(now + HOUR);
    expect(m.usage?.windows.five_hour?.utilization).toBe(0.4);
    expect(
      claudePoolMemberFromMetadata(
        "a",
        { claude_pool_limited: { until: new Date(now - 1).toISOString() } },
        now,
      ).limited_until,
    ).toBeUndefined();
  });
});

describe("pick", () => {
  it("prefers the weekly capacity that expires soonest", () => {
    const pick = pickClaudePoolCredential({
      members: [
        member("late", { week: 0.2, weekResetsIn: 120 * HOUR }),
        member("soon", { week: 0.2, weekResetsIn: 10 * HOUR }),
      ],
      cost,
      now,
    });
    expect(pick).toEqual({ credential_id: "soon" });
  });

  it("skips a subscription where a heavy turn would not fit in 5 hours", () => {
    const pick = pickClaudePoolCredential({
      members: [
        member("full", { five: 0.91, weekResetsIn: 10 * HOUR }),
        member("ok", { five: 0.5, weekResetsIn: 100 * HOUR }),
      ],
      cost,
      now,
    });
    expect(pick).toEqual({ credential_id: "ok" });
  });

  it("counts turns already running on a subscription", () => {
    const pick = pickClaudePoolCredential({
      members: [
        member("busy", { five: 0.8, weekResetsIn: 10 * HOUR, reserved: 0.15 }),
        member("idle", { five: 0.5, weekResetsIn: 100 * HOUR }),
      ],
      cost,
      now,
    });
    expect(pick).toEqual({ credential_id: "idle" });
  });

  it("skips a subscription whose week is used up, and one marked limited", () => {
    const pick = pickClaudePoolCredential({
      members: [
        member("week", { week: 0.99, weekResetsIn: 2 * HOUR }),
        member("limited", { limited_until: now + HOUR }),
        member("ok", { week: 0.9, weekResetsIn: 100 * HOUR }),
      ],
      cost,
      now,
    });
    expect(pick).toEqual({ credential_id: "ok" });
  });

  it("keeps the current subscription unless another is much better", () => {
    const members = [
      member("a", { week: 0.5, weekResetsIn: 50 * HOUR }),
      member("b", { week: 0.5, weekResetsIn: 40 * HOUR }),
    ];
    expect(
      pickClaudePoolCredential({ members, cost, current: "a", now }),
    ).toEqual({ credential_id: "a" });
    expect(
      pickClaudePoolCredential({
        members: [
          members[0],
          member("b", { week: 0.5, weekResetsIn: 20 * HOUR }),
        ],
        cost,
        current: "a",
        now,
      }),
    ).toEqual({ credential_id: "a" }); // 2.5 times better: not enough
    expect(
      pickClaudePoolCredential({
        members: [
          members[0],
          member("b", { week: 0.5, weekResetsIn: 15 * HOUR }),
        ],
        cost,
        current: "a",
        now,
      }),
    ).toEqual({ credential_id: "b" });
  });

  it("holds until the earliest time one can take a turn", () => {
    expect(
      pickClaudePoolCredential({
        members: [
          member("a", { five: 1, fiveResetsIn: 3 * HOUR }),
          member("b", { five: 0.95, fiveResetsIn: 2 * HOUR }),
          member("c", { limited_until: now + 4 * HOUR }),
        ],
        cost,
        now,
      }),
    ).toEqual({ hold_until: now + 2 * HOUR, next_credential_id: "b" });
    expect(
      pickClaudePoolCredential({
        members: [member("a", { five: 0.85, reserved: 0.1 })],
        cost,
        now,
      }),
    ).toEqual({
      hold_until: now + CLAUDE_POOL_RESERVATION_MS,
      next_credential_id: "a",
    });
    expect(pickClaudePoolCredential({ members: [], cost, now })).toEqual({});
  });

  it("uses a subscription never reported as unused", () => {
    expect(
      pickClaudePoolCredential({
        members: [member("used", { five: 0.95 }), { credential_id: "new" }],
        cost,
        now,
      }),
    ).toEqual({ credential_id: "new" });
  });
});

describe("forecast", () => {
  it("sums what is left of each week", () => {
    const forecast = claudePoolForecast(
      [member("a", { week: 0.25 }), { credential_id: "b" }],
      now,
    );
    expect(forecast.members).toBe(2);
    expect(forecast.remaining).toBeCloseTo(1.75);
  });

  it("runs out when every week is used before it resets", () => {
    // Each used half its week in the first 12 hours of a week: 1/24 per hour
    // each, 1/12 for the pool; 1 left, so about 12 hours.
    const forecast = claudePoolForecast(
      [
        member("a", { week: 0.5, weekResetsIn: 156 * HOUR }),
        member("b", { week: 0.5, weekResetsIn: 156 * HOUR }),
      ],
      now,
    );
    expect(forecast.ratePerHour).toBeCloseTo(1 / 12);
    expect(forecast.runsOutAt).toBe(now + 12 * HOUR);
  });

  it("does not run out when resets come first", () => {
    const forecast = claudePoolForecast(
      [
        member("a", { week: 0.1, weekResetsIn: 12 * HOUR }),
        member("b", { week: 0.1, weekResetsIn: 100 * HOUR }),
      ],
      now,
    );
    expect(forecast.ratePerHour).toBeGreaterThan(0);
    expect(forecast.runsOutAt).toBeUndefined();
  });
});

describe("how much more the pool could take", () => {
  it("counts the room a subscription loses unused at its reset", () => {
    // Half a week left, reset in 84 hours, then a full week: the room before
    // the reset limits a steady rate to 0.5 / 84 an hour; spending faster
    // runs out before the reset refills it.
    const forecast = claudePoolForecast(
      [member("a", { week: 0.5, weekResetsIn: 84 * HOUR })],
      now,
    );
    expect(forecast.maxRatePerHour).toBeCloseTo(0.5 / 84, 5);
  });

  it("adds the resets on the way, across subscriptions", () => {
    // 0.1 left resetting in 12 hours, 0.9 left resetting in 100. By 100
    // hours: 0.1 + 0.9 + the refilled first one = 2 (0.02 an hour); by the
    // week's end the second one has refilled too: 3 in 168 hours, the
    // tighter of the two.
    const forecast = claudePoolForecast(
      [
        member("a", { week: 0.9, weekResetsIn: 12 * HOUR }),
        member("b", { week: 0.1, weekResetsIn: 100 * HOUR }),
      ],
      now,
    );
    expect(forecast.maxRatePerHour).toBeCloseTo(3 / 168, 5);
  });

  it("counts a subscription with no known reset as full and not resetting", () => {
    expect(
      claudePoolForecast([{ credential_id: "new" }], now).maxRatePerHour,
    ).toBeCloseTo(1 / 168, 5);
  });

  it("the next to reset is about weekly room, not Auto's next pick", () => {
    // Out of five-hour room: Auto picks another now, but its week's room is
    // still the first to be lost.
    const members = [
      member("soon", { five: 0.99, week: 0.5, weekResetsIn: 10 * HOUR }),
      member("later", { week: 0.5, weekResetsIn: 100 * HOUR }),
    ];
    expect(claudePoolForecast(members, now).useFirst?.credential_id).toBe(
      "soon",
    );
    expect(pickClaudePoolCredential({ members, cost, now })).toEqual({
      credential_id: "later",
    });
  });

  it("names the subscription to spend first: the soonest reset with room", () => {
    const forecast = claudePoolForecast(
      [
        member("full", { week: 1, weekResetsIn: 5 * HOUR }),
        member("soon", { week: 0.85, weekResetsIn: 16 * HOUR }),
        member("later", { week: 0.2, weekResetsIn: 50 * HOUR }),
      ],
      now,
    );
    expect(forecast.useFirst).toEqual({
      credential_id: "soon",
      left: expect.closeTo(0.15, 5),
      resetsAt: sec(now + 16 * HOUR) * 1000,
    });
  });
});

describe("usage history", () => {
  const reading = (agoHours: number, week: number, resetsIn = 72 * HOUR) => ({
    at: now - agoHours * HOUR,
    week,
    resets_at: sec(now + resetsIn),
  });
  const usage = (week: number, observedAgo = 0, resetsIn = 72 * HOUR) =>
    member("x", { week, observedAgo, weekResetsIn: resetsIn }).usage;

  it("adds a newer reading at most every half hour, or when the week resets", () => {
    expect(appendClaudeUsageHistory(undefined, undefined, now)).toBeUndefined();
    const first = appendClaudeUsageHistory(undefined, usage(0.1), now)!;
    expect(first).toEqual([reading(0, 0.1)]);
    // The same report, or one 10 minutes later: nothing to add.
    expect(appendClaudeUsageHistory(first, usage(0.1), now)).toBeUndefined();
    const later = now + HOUR / 6;
    expect(
      appendClaudeUsageHistory(first, usage(0.12, -HOUR / 6), later),
    ).toBeUndefined();
    // Half an hour later: added.
    const half = now + HOUR / 2;
    expect(
      appendClaudeUsageHistory(first, usage(0.15, -HOUR / 2), half),
    ).toHaveLength(2);
    // A reset is added at once.
    expect(
      appendClaudeUsageHistory(
        first,
        usage(0.01, -HOUR / 6, 7 * 24 * HOUR),
        later,
      ),
    ).toHaveLength(2);
  });

  it("drops readings older than two days and bad entries", () => {
    const stored = [
      reading(50, 0.1),
      reading(10, 0.2),
      { at: "x", week: 0.3, resets_at: 1 },
    ];
    expect(parseClaudeUsageHistory(stored)).toHaveLength(2);
    expect(
      appendClaudeUsageHistory(stored, usage(0.2, 10 * HOUR), now),
    ).toEqual([reading(10, 0.2)]);
  });

  it("is read from credential metadata", () => {
    const history = [reading(3, 0.1)];
    expect(
      claudePoolMemberFromMetadata(
        "a",
        { [CLAUDE_USAGE_HISTORY_METADATA_KEY]: history },
        now,
      ).history,
    ).toEqual(history);
  });
});

describe("recent rate", () => {
  const at = (agoHours: number, week: number, resetsIn = 72 * HOUR) => ({
    at: now - agoHours * HOUR,
    week,
    resets_at: sec(now + resetsIn),
  });

  it("is unknown until the readings cover two hours", () => {
    expect(
      claudePoolRecentRate([member("a", { week: 0.5 })], now),
    ).toBeUndefined();
    expect(
      claudePoolRecentRate(
        [member("a", { week: 0.5, history: [at(1, 0.4)] })],
        now,
      ),
    ).toBeUndefined();
  });

  it("counts what was used in the last day, wherever it was used", () => {
    // Turns concentrated on one subscription at a time, weeks staggered:
    // a used 0.3 in the first half of the day, then b 0.3. The pool used 0.6
    // in 24 hours, whatever each week's average says.
    const a = member("a", {
      week: 0.9,
      weekResetsIn: 24 * HOUR,
      history: [at(24, 0.6, 24 * HOUR), at(12, 0.9, 24 * HOUR)],
    });
    const b = member("b", {
      week: 0.35,
      weekResetsIn: 160 * HOUR,
      observedAgo: 0,
      history: [at(24, 0.05, 160 * HOUR), at(12, 0.05, 160 * HOUR)],
    });
    const rate = claudePoolRecentRate([a, b], now)!;
    expect(rate.hours).toBeCloseTo(24);
    expect(rate.ratePerHour * 24).toBeCloseTo(0.3 + 0.3);
    const forecast = claudePoolForecast([a, b], now);
    expect(forecast.rateFrom).toBe("recent");
    expect(forecast.rateHours).toBeCloseTo(24);
    expect(forecast.ratePerHour).toBeCloseTo(0.6 / 24);
    // The week averages would claim far more: b alone used 0.3 of its week
    // in 8 hours, counted over 12.
    expect(
      claudePoolForecast(
        [
          { ...a, history: undefined },
          { ...b, history: undefined },
        ],
        now,
      ).ratePerHour,
    ).toBeGreaterThan(0.6 / 24);
  });

  it("uses the window every member's readings cover", () => {
    // a has readings for a day (0.24 used evenly); b only for 3 hours, in
    // which it used 0.3. Over the last 3 hours the pool used 0.3 plus a's
    // share of its last 12-hour interval (0.12 * 3/12).
    const a = member("a", {
      week: 0.34,
      history: [at(24, 0.1), at(12, 0.22)],
    });
    const b = member("b", { week: 0.4, history: [at(3, 0.1)] });
    const rate = claudePoolRecentRate([a, b], now)!;
    expect(rate.hours).toBeCloseTo(3);
    expect(rate.ratePerHour).toBeCloseTo((0.3 + 0.03) / 3);
    // A member with a single reading says nothing about the rate.
    const c = member("c", { week: 0.9 });
    expect(claudePoolRecentRate([a, b, c], now)!.ratePerHour).toBeCloseTo(
      (0.3 + 0.03) / 3,
    );
  });

  it("counts a new week's usage from its reset, inside the window", () => {
    // a: readings a day ago and now; its week reset an hour ago. b limits the
    // window to the last 3 hours. All of a's 0.2 accrued after the reset,
    // inside the window.
    const a = member("a", {
      week: 0.2,
      weekResetsIn: 7 * 24 * HOUR - HOUR,
      history: [at(24, 0.9, -HOUR)],
    });
    const b = member("b", { week: 0.1, history: [at(3, 0.1)] });
    const rate = claudePoolRecentRate([a, b], now)!;
    expect(rate.hours).toBeCloseTo(3);
    expect(rate.ratePerHour * 3).toBeCloseTo(0.2);
  });

  it("counts a week that reset from zero", () => {
    const a = member("a", {
      week: 0.1,
      weekResetsIn: 7 * 24 * HOUR - 2 * HOUR,
      history: [at(6, 0.8, 4 * HOUR - 7 * 24 * HOUR + 7 * 24 * HOUR)],
    });
    const rate = claudePoolRecentRate([a], now)!;
    expect(rate.ratePerHour * rate.hours).toBeCloseTo(0.1);
  });
});

describe("reservations", () => {
  it("keeps only valid ones still in effect", () => {
    const r = parseClaudePoolReservations(
      {
        aa: { amount: 0.02, expires: now + 60_000 },
        bb: { amount: 0.02, expires: now - 1 },
        cc: { amount: 7, expires: now + 60_000 },
        "not-hex": { amount: 0.02, expires: now + 60_000 },
        dd: { amount: 0.03, expires: now + 48 * HOUR },
      },
      now,
    );
    expect(Object.keys(r)).toEqual(["aa"]);
    expect(claudePoolReservedAmount(r)).toBeCloseTo(0.02);
    expect(parseClaudePoolReservations([1, 2], now)).toEqual({});
  });
});

describe("a refused sign-in", () => {
  const at = new Date(now - HOUR).toISOString();
  const signedIn = new Date(now - 48 * HOUR).toISOString();
  const refused = {
    verified_at: signedIn,
    claude_pool_refused: { at, sign_in: signedIn },
  };

  it("lasts until the subscription is reconnected, or works again", () => {
    expect(claudeSignInRefused(refused)).toBe(true);
    // Connected before CoCalc noted when.
    expect(
      claudeSignInRefused({ claude_pool_refused: { at, sign_in: null } }),
    ).toBe(true);
    expect(claudeSignInRefused({ ...refused, verified_at: at })).toBe(false);
    const reported = (ms: number) => ({
      ...refused,
      claude_usage: { observed_at: new Date(ms).toISOString() },
    });
    expect(claudeSignInRefused(reported(now - 2 * HOUR))).toBe(true);
    expect(claudeSignInRefused(reported(now))).toBe(false);
    for (const metadata of [undefined, null, {}, { claude_pool_refused: null }])
      expect(claudeSignInRefused(metadata)).toBe(false);
  });

  it("is never picked nor waited for, even as the current one", () => {
    const bad = claudePoolMemberFromMetadata("a", refused, now);
    expect(claudePoolAvailableAt(bad, cost, now)).toBe(Infinity);
    expect(
      pickClaudePoolCredential({
        members: [bad, member("b", { week: 0.9 })],
        cost,
        current: "a",
        now,
      }),
    ).toEqual({ credential_id: "b" });
    // The other one is full: wait for that one.
    expect(
      pickClaudePoolCredential({
        members: [bad, member("b", { five: 1 })],
        cost,
        current: "a",
        now,
      }),
    ).toMatchObject({ next_credential_id: "b" });
    expect(pickClaudePoolCredential({ members: [bad], cost, now })).toEqual({});
  });

  it("is tried again after a while, later each time, by one conversation", () => {
    const MINUTE = 60_000;
    const mark = (extra: object = {}) =>
      claudeRefusedMark({
        ...refused,
        claude_pool_refused: { ...refused.claude_pool_refused, ...extra },
      })!;
    const after = (tries?: number) =>
      (claudeRefusedRetryAt(mark({ tries }), "t", now) - Date.parse(at)) /
      MINUTE;
    expect([undefined, 1, 2, 3, 20].map(after)).toEqual([10, 10, 30, 90, 1440]);
    const until = new Date(now + 5 * MINUTE).toISOString();
    const trial = mark({ trial: { turn: "t", until } });
    expect(claudeRefusedRetryAt(trial, "t", now)).toBe(now);
    expect(claudeRefusedRetryAt(trial, "other", now)).toBe(now + 5 * MINUTE);
  });

  it("does not count in the forecast", () => {
    const bad = { ...member("a", { week: 0.1 }), refused: true };
    expect(claudePoolForecast([bad, member("b", { week: 0.5 })], now)).toEqual(
      claudePoolForecast([member("b", { week: 0.5 })], now),
    );
  });
});
