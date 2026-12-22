/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const FAKE_KEY = "hsk-0123456789abcdefghijklmnopqrstuvwxyz";
let mockSettings: Record<string, unknown> = {};
let mockBay = "bay-0";
const mockAlert = jest.fn(async (_opts: any) => undefined);
const mockCleared = jest.fn(async (_subject: string) => undefined);
const mockLock = jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) =>
  fn(),
);

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => mockSettings,
}));
jest.mock("@cocalc/server/hosts/condition-alert", () => ({
  conditionAlert: (opts: any) => mockAlert(opts),
  conditionCleared: (subject: string) => mockCleared(subject),
}));
jest.mock("@cocalc/database/pool", () => ({
  withSessionAdvisoryLock: (opts: any) => mockLock(opts),
}));
// the billing client, answering as each test says
let mockBilling: { credit: () => any; lastDay: () => any; usage: () => any };
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  getCredit: async () => mockBilling.credit(),
  getLastDayCost: async () => mockBilling.lastDay(),
  getUsageCostHistory: async () => mockBilling.usage(),
}));
jest.mock("@cocalc/cloud/hyperstack/config", () => ({
  setHyperstackConfig: () => {},
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => mockBay,
}));
jest.mock("@cocalc/server/cluster-config", () => ({
  getConfiguredClusterSeedBayId: () => "bay-0",
}));

import {
  HYPERSTACK_SPEND_ALERT_SUBJECT,
  HYPERSTACK_SPEND_ERROR_SUBJECT,
  hyperstackSpendErrorText,
  hyperstackSpendFromBilling,
  hyperstackSpendLimits,
  hyperstackSpendProblems,
  HYPERSTACK_SPEND_CHECK_INTERVAL_MS,
  HYPERSTACK_SPEND_ERROR_BODY,
  HYPERSTACK_SPEND_READ_TIMEOUT_MS,
  READ_ERROR_ALERT_AFTER_MS,
  REMINDER_MINUTES,
  resetHyperstackSpendMonitorState,
  runHyperstackSpendCheck,
  runHyperstackSpendMonitorOnce,
  runsHyperstackSpendMonitor,
  startHyperstackSpendMonitor,
  type HyperstackSpendSnapshot,
} from "./hyperstack-spend-monitor";

// every amount in these fixtures is made up
const quiet: HyperstackSpendSnapshot = {
  credit: -20,
  threshold: -4000,
  can_create_instance: true,
  last_day_cost_usd: 3,
  burn_rate_usd_per_hour: 0.35,
};
const limits = { hourly_usd: 5, daily_usd: 50, balance_usd: -500 };

beforeEach(() => {
  mockSettings = {
    hyperstack_api_key: FAKE_KEY,
    hyperstack_spend_alert_hourly_usd: 5,
    hyperstack_spend_alert_daily_usd: 50,
    hyperstack_spend_alert_balance_usd: -500,
  };
  mockBay = "bay-0";
  mockAlert.mockClear();
  mockCleared.mockClear();
  mockLock.mockClear();
  mockLock.mockImplementation(async ({ fn }) => fn());
  resetHyperstackSpendMonitorState();
  // (made-up amounts)
  mockBilling = {
    credit: () => ({
      credit: -20,
      threshold: -4000,
      can_create_instance: true,
    }),
    lastDay: () => ({ total_cost: 3 }),
    usage: () => [
      { active: true, exclude_billing: false, bill_per_minute: 0.005 },
      { active: false, exclude_billing: false, bill_per_minute: 9 },
    ],
  };
});

describe("hyperstackSpendLimits", () => {
  it("treats empty and 0 as disabled, but keeps any balance limit", () => {
    expect(
      hyperstackSpendLimits({
        hyperstack_spend_alert_hourly_usd: "",
        hyperstack_spend_alert_daily_usd: 0,
        hyperstack_spend_alert_balance_usd: "",
      }),
    ).toEqual({
      hourly_usd: undefined,
      daily_usd: undefined,
      balance_usd: undefined,
    });
    expect(
      hyperstackSpendLimits({
        hyperstack_spend_alert_hourly_usd: "2.5",
        hyperstack_spend_alert_daily_usd: "abc",
        hyperstack_spend_alert_balance_usd: 0,
      }),
    ).toEqual({ hourly_usd: 2.5, daily_usd: undefined, balance_usd: 0 });
  });
});

describe("hyperstackSpendProblems", () => {
  it("(control) reports nothing within the limits", () => {
    expect(hyperstackSpendProblems(quiet, limits)).toEqual([]);
  });

  it("reports each crossed limit", () => {
    const problems = hyperstackSpendProblems(
      {
        ...quiet,
        credit: -600,
        last_day_cost_usd: 51,
        burn_rate_usd_per_hour: 5.01,
      },
      limits,
    );
    expect(problems).toEqual([
      "The spend rate is above the limit of $5.00/hour.",
      "The last day's cost is above the limit of $50.00.",
      "The balance is below the limit of -$500.00.",
    ]);
  });

  it("always reports Hyperstack's own limit, even with no settings", () => {
    expect(
      hyperstackSpendProblems({ ...quiet, can_create_instance: false }, {}),
    ).toEqual([
      "Hyperstack is refusing new VMs for this account (can_create_instance is false).",
    ]);
    expect(hyperstackSpendProblems({ ...quiet, credit: -3600.01 }, {})).toEqual(
      [
        "The balance is within 10% of Hyperstack's limit of -$4000.00; at the limit Hyperstack refuses new VMs.",
      ],
    );
    expect(hyperstackSpendProblems({ ...quiet, credit: -3599 }, {})).toEqual(
      [],
    );
  });

  it("names limits, not the changing amounts", () => {
    const a = hyperstackSpendProblems(
      { ...quiet, burn_rate_usd_per_hour: 6 },
      limits,
    );
    const b = hyperstackSpendProblems(
      { ...quiet, burn_rate_usd_per_hour: 9.37 },
      limits,
    );
    expect(a).toEqual(b);
  });
});

describe("hyperstackSpendErrorText", () => {
  const MARKER = "PROVIDER-TEXT-MARKER";
  it("is a fixed class and the HTTP status: never the error's own text", () => {
    const http = Object.assign(
      new Error(`Request failed: ${MARKER} api_key=${FAKE_KEY}`),
      {
        response: { status: 401, data: { message: MARKER } },
        config: { headers: { api_key: FAKE_KEY } },
      },
    );
    expect(hyperstackSpendErrorText(http)).toBe("HTTP error (HTTP 401)");
    // a provider "status: false" answer, surfaced as a plain error
    expect(hyperstackSpendErrorText(new Error(`${MARKER}: refused`))).toBe(
      "request failed",
    );
    // a status that isn't one is ignored
    expect(
      hyperstackSpendErrorText(
        Object.assign(new Error(MARKER), { status: "x" }),
      ),
    ).toBe("request failed");
  });
});

describe("runHyperstackSpendCheck", () => {
  it("alerts while a limit is crossed", async () => {
    const result = await runHyperstackSpendCheck({
      read: async () => ({ ...quiet, burn_rate_usd_per_hour: 12 }),
    });
    expect(result).toBe(1);
    expect(mockAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: HYPERSTACK_SPEND_ALERT_SUBJECT,
        body: expect.stringContaining("spend rate is above the limit of $5.00"),
      }),
    );
    expect(mockCleared).toHaveBeenCalledWith(HYPERSTACK_SPEND_ERROR_SUBJECT);
  });

  it("(control) clears the alert within the limits", async () => {
    expect(await runHyperstackSpendCheck({ read: async () => quiet })).toBe(0);
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockCleared).toHaveBeenCalledWith(HYPERSTACK_SPEND_ALERT_SUBJECT);
  });

  it("does nothing without an API key", async () => {
    mockSettings = {};
    const read = jest.fn();
    expect(await runHyperstackSpendCheck({ read })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("alerts on unreadable billing only after an hour, without the key", async () => {
    const read = async () => {
      throw Object.assign(new Error(`boom ${FAKE_KEY}`), {
        config: { headers: { api_key: FAKE_KEY } },
      });
    };
    const t0 = 1_000_000_000_000;
    await runHyperstackSpendCheck({ read, now: t0 });
    await runHyperstackSpendCheck({ read, now: t0 + 59 * 60_000 });
    expect(mockAlert).not.toHaveBeenCalled();
    await runHyperstackSpendCheck({ read, now: t0 + 61 * 60_000 });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const { subject, body } = mockAlert.mock.calls[0][0];
    expect(subject).toBe(HYPERSTACK_SPEND_ERROR_SUBJECT);
    expect(body).not.toContain(FAKE_KEY);
    // a successful read resets the clock and clears the error alert
    await runHyperstackSpendCheck({ read: async () => quiet, now: t0 + 62 });
    expect(mockCleared).toHaveBeenCalledWith(HYPERSTACK_SPEND_ERROR_SUBJECT);
  });
});

describe("which bay runs it", () => {
  it("only the seed bay", () => {
    expect(runsHyperstackSpendMonitor()).toBe(true);
    mockBay = "bay-1";
    expect(runsHyperstackSpendMonitor()).toBe(false);
    startHyperstackSpendMonitor();
    expect(mockLock).not.toHaveBeenCalled();
  });
});

describe("the default read, through the billing client", () => {
  const spendCleared = () =>
    mockCleared.mock.calls.some((c) => c[0] === HYPERSTACK_SPEND_ALERT_SUBJECT);

  it("a rate per minute is a rate per hour (x60), and inactive or excluded rows don't count", async () => {
    // 0.1/min = 6/hour: above the 5/hour limit
    mockBilling.usage = () => [
      { active: true, exclude_billing: false, bill_per_minute: 0.1 },
      { active: true, exclude_billing: true, bill_per_minute: 50 },
      { active: false, exclude_billing: false, bill_per_minute: 50 },
    ];
    expect(await runHyperstackSpendCheck()).toBe(1);
    expect(mockAlert.mock.calls[0][0].body).toContain("spend rate is above");
    // 0.05/min = 3/hour: within it (an excluded row would push it over)
    mockBilling.usage = () => [
      { active: true, exclude_billing: false, bill_per_minute: 0.05 },
      { active: true, exclude_billing: true, bill_per_minute: 50 },
    ];
    mockAlert.mockClear();
    expect(await runHyperstackSpendCheck()).toBe(0);
  });

  it("an active, billed resource with no rate is reported, never counted as 0", async () => {
    mockBilling.usage = () => [
      { active: true, exclude_billing: false, bill_per_minute: null },
    ];
    expect(await runHyperstackSpendCheck()).toBe(1);
    expect(mockAlert.mock.calls[0][0].body).toContain("report no rate");
  });

  const malformed: Array<[string, Partial<typeof mockBilling>]> = [
    ["a data-less credit answer", { credit: () => undefined }],
    ["a data-less last-day answer", { lastDay: () => undefined }],
    [
      "a null credit",
      {
        credit: () => ({
          credit: null,
          threshold: -4000,
          can_create_instance: true,
        }),
      },
    ],
    [
      "a null threshold",
      {
        credit: () => ({
          credit: -20,
          threshold: null,
          can_create_instance: true,
        }),
      },
    ],
    [
      "a missing can_create_instance",
      { credit: () => ({ credit: -20, threshold: -4000 }) },
    ],
    ["a null total cost", { lastDay: () => ({ total_cost: null }) }],
    ["non-object data", { credit: () => "oops" }],
    ["a non-array usage", { usage: () => ({ rows: [] }) }],
    [
      "an empty usage while the credit is unreadable",
      { usage: () => [], credit: () => ({}) },
    ],
    [
      "a malformed active rate",
      {
        usage: () => [
          { active: true, exclude_billing: false, bill_per_minute: "abc" },
        ],
      },
    ],
    [
      "a negative rate",
      {
        usage: () => [
          { active: true, exclude_billing: false, bill_per_minute: -1 },
        ],
      },
    ],
    ["a row without active", { usage: () => [{ bill_per_minute: 1 }] }],
    [
      "a row without exclude_billing",
      { usage: () => [{ active: true, bill_per_minute: 1 }] },
    ],
    [
      "a null exclude_billing",
      {
        usage: () => [
          { active: true, exclude_billing: null, bill_per_minute: 1 },
        ],
      },
    ],
    [
      "a credit too large to be a number",
      {
        credit: () => ({
          credit: "9".repeat(320),
          threshold: -4000,
          can_create_instance: true,
        }),
      },
    ],
    [
      "a threshold too large to be a number",
      {
        credit: () => ({
          credit: -20,
          threshold: "-" + "9".repeat(320),
          can_create_instance: true,
        }),
      },
    ],
    [
      "rates whose hourly total overflows",
      {
        usage: () => [
          { active: true, exclude_billing: false, bill_per_minute: 1e307 },
          { active: true, exclude_billing: false, bill_per_minute: 1e307 },
        ],
      },
    ],
    [
      "a malformed exclude_billing",
      {
        usage: () => [
          { active: true, exclude_billing: "no", bill_per_minute: 1 },
        ],
      },
    ],
  ];

  it.each(malformed)(
    "%s: a read error (the spend alert untouched), alerted after an hour",
    async (_name, override) => {
      Object.assign(mockBilling, override);
      const t0 = 1_000_000_000_000;
      expect(await runHyperstackSpendCheck({ now: t0 })).toBeUndefined();
      expect(spendCleared()).toBe(false);
      expect(mockAlert).not.toHaveBeenCalled();
      await runHyperstackSpendCheck({ now: t0 + 61 * 60_000 });
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(mockAlert.mock.calls[0][0].subject).toBe(
        HYPERSTACK_SPEND_ERROR_SUBJECT,
      );
      expect(spendCleared()).toBe(false);
    },
  );

  it("the alert's text is a stable class, never the provider's text", async () => {
    const MARKER = "PROVIDER-TEXT-MARKER";
    mockBilling.credit = () => {
      throw Object.assign(new Error(`${MARKER} ${FAKE_KEY}`), {
        response: { status: 500, data: MARKER },
      });
    };
    const t0 = 1_000_000_000_000;
    await runHyperstackSpendCheck({ now: t0 });
    await runHyperstackSpendCheck({ now: t0 + 61 * 60_000 });
    const body = mockAlert.mock.calls[0][0].body;
    // (one fixed body, whatever failed: the class is in the log)
    expect(body).toBe(HYPERSTACK_SPEND_ERROR_BODY);
    expect(body).not.toContain(MARKER);
    expect(body).not.toContain(FAKE_KEY);
  });

  it("a read that never answers ends at the timeout, and is a read error", async () => {
    jest.useFakeTimers();
    try {
      mockBilling.usage = () => new Promise(() => {});
      const t0 = 1_000_000_000_000;
      const check = runHyperstackSpendCheck({ now: t0 });
      await jest.advanceTimersByTimeAsync(HYPERSTACK_SPEND_READ_TIMEOUT_MS + 1);
      expect(await check).toBeUndefined();
      const later = runHyperstackSpendCheck({ now: t0 + 61 * 60_000 });
      await jest.advanceTimersByTimeAsync(HYPERSTACK_SPEND_READ_TIMEOUT_MS + 1);
      await later;
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(mockAlert.mock.calls[0][0].body).toBe(HYPERSTACK_SPEND_ERROR_BODY);
    } finally {
      jest.useRealTimers();
    }
  });

  it("a later failure after a recovery waits its own hour", async () => {
    const good = mockBilling.credit;
    const bad = () => undefined;
    const t0 = 1_000_000_000_000;
    mockBilling.credit = bad;
    await runHyperstackSpendCheck({ now: t0 });
    await runHyperstackSpendCheck({ now: t0 + 61 * 60_000 });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    mockBilling.credit = good;
    await runHyperstackSpendCheck({ now: t0 + 62 * 60_000 });
    mockAlert.mockClear();
    mockBilling.credit = bad;
    await runHyperstackSpendCheck({ now: t0 + 63 * 60_000 });
    await runHyperstackSpendCheck({ now: t0 + 100 * 60_000 });
    expect(mockAlert).not.toHaveBeenCalled();
    await runHyperstackSpendCheck({ now: t0 + 124 * 60_000 });
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });
});

describe("the monitor's runs", () => {
  it("a lock held elsewhere for over an hour is alerted like an unreadable bill", async () => {
    mockLock.mockImplementation(async () => undefined);
    const t0 = 1_000_000_000_000;
    await runHyperstackSpendMonitorOnce(t0);
    await runHyperstackSpendMonitorOnce(t0 + 59 * 60_000);
    expect(mockAlert).not.toHaveBeenCalled();
    await runHyperstackSpendMonitorOnce(t0 + 61 * 60_000);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0].subject).toBe(
      HYPERSTACK_SPEND_ERROR_SUBJECT,
    );
    // the lock free again: the check runs, and the clock restarts
    mockLock.mockImplementation(async ({ fn }) => fn());
    mockAlert.mockClear();
    await runHyperstackSpendMonitorOnce(t0 + 62 * 60_000);
    mockLock.mockImplementation(async () => undefined);
    await runHyperstackSpendMonitorOnce(t0 + 63 * 60_000);
    await runHyperstackSpendMonitorOnce(t0 + 100 * 60_000);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("starts with a check at once, then one every interval", async () => {
    jest.useFakeTimers();
    try {
      startHyperstackSpendMonitor();
      await Promise.resolve();
      expect(mockLock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(HYPERSTACK_SPEND_CHECK_INTERVAL_MS);
      expect(mockLock).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("amounts, durations and the outstanding reads", () => {
  it("reads the exponent form (a true 0E-9) and signed amounts", async () => {
    mockBilling.credit = () => ({
      credit: "-2E1",
      threshold: "-4.0e3",
      can_create_instance: true,
    });
    mockBilling.usage = () => [
      { active: true, exclude_billing: false, bill_per_minute: "0E-9" },
    ];
    expect(await runHyperstackSpendCheck()).toBe(0);
  });

  it("reads a sign, a fraction and an exponent together (+1.0e2)", () => {
    const read = hyperstackSpendFromBilling({
      credit: {
        credit: "+1.0e2",
        threshold: "-1.5E+3",
        can_create_instance: true,
      },
      lastDay: { total_cost: "2.50e0" },
      usage: [
        { active: true, exclude_billing: false, bill_per_minute: "+1.0e-2" },
      ],
    });
    expect(read.credit).toBe(100);
    expect(read.threshold).toBe(-1500);
    expect(read.last_day_cost_usd).toBe(2.5);
    expect(read.burn_rate_usd_per_hour).toBeCloseTo(0.6, 12);
  });

  it("an amount too small for a double reads the same as a string and as a number (-1e-400)", () => {
    const read = (bill_per_minute: unknown) =>
      hyperstackSpendFromBilling({
        credit: { credit: -20, threshold: -4000, can_create_instance: true },
        lastDay: { total_cost: 3 },
        usage: [{ active: true, exclude_billing: false, bill_per_minute }],
      });
    // (both are -0: not below zero, so a rate of 0, never refused one way only)
    // (the number is built at run time: a literal that underflows is a lint error)
    expect(read("-1e-400")).toEqual(read(Number("-1e-400")));
    expect(read("-1e-400").burn_rate_usd_per_hour).toBe(0);
  });

  it("the durations: 15 min checks, 60 s reads, 1 h before alerting, 6 h reminders", async () => {
    expect(HYPERSTACK_SPEND_CHECK_INTERVAL_MS).toBe(15 * 60_000);
    expect(HYPERSTACK_SPEND_READ_TIMEOUT_MS).toBe(60_000);
    expect(READ_ERROR_ALERT_AFTER_MS).toBe(60 * 60_000);
    expect(REMINDER_MINUTES).toBe(360);
    mockBilling.usage = () => [
      { active: true, exclude_billing: false, bill_per_minute: 1 },
    ];
    await runHyperstackSpendCheck();
    expect(mockAlert.mock.calls[0][0].reminderMinutes).toBe(360);
  });

  it("at most one set of reads at a time: a hung read and 3 more runs make 3 requests in all", async () => {
    jest.useFakeTimers();
    try {
      const calls = { credit: 0, lastDay: 0, usage: 0 };
      const good = { ...mockBilling };
      mockBilling = {
        credit: () => (calls.credit++, good.credit()),
        lastDay: () => (calls.lastDay++, good.lastDay()),
        usage: () => (calls.usage++, new Promise(() => {})),
      };
      const t0 = 1_000_000_000_000;
      for (let i = 0; i < 4; i++) {
        const run = runHyperstackSpendCheck({ now: t0 + i * 60_000 });
        await jest.advanceTimersByTimeAsync(
          HYPERSTACK_SPEND_READ_TIMEOUT_MS + 1,
        );
        expect(await run).toBeUndefined();
      }
      expect(calls).toEqual({ credit: 1, lastDay: 1, usage: 1 });
    } finally {
      jest.useRealTimers();
    }
  });

  it("an early failure: no new reads until its siblings settle, then a good run succeeds", async () => {
    let release!: (v: unknown) => void;
    const calls = { usage: 0 };
    const good = { ...mockBilling };
    mockBilling.credit = () => {
      throw new Error("refused");
    };
    mockBilling.usage = () => (
      calls.usage++,
      new Promise((resolve) => (release = resolve))
    );
    expect(await runHyperstackSpendCheck()).toBeUndefined();
    // (the usage read still runs: a new check starts no reads)
    mockBilling.credit = good.credit;
    expect(await runHyperstackSpendCheck()).toBeUndefined();
    expect(calls.usage).toBe(1);
    release(good.usage());
    await new Promise((r) => setImmediate(r));
    mockBilling.usage = good.usage;
    expect(await runHyperstackSpendCheck()).toBe(0);
  });

  it("one clock for every unsuccessful check: lock unavailable and read errors interleaved alert after an hour", async () => {
    const t0 = 1_000_000_000_000;
    mockBilling.credit = () => undefined;
    for (let minute = 0; minute <= 105; minute += 15) {
      if ((minute / 15) % 2 === 0) {
        mockLock.mockImplementation(async () => undefined);
      } else {
        mockLock.mockImplementation(async ({ fn }) => fn());
      }
      await runHyperstackSpendMonitorOnce(t0 + minute * 60_000);
      // (one clock from the first unsuccessful check at minute 0: still
      //  quiet at 45, alerted at exactly 60)
      if (minute === 45) expect(mockAlert).not.toHaveBeenCalled();
      if (minute === 60) expect(mockAlert).toHaveBeenCalledTimes(1);
    }
    expect(mockAlert).toHaveBeenCalled();
    expect(
      mockAlert.mock.calls.every(
        (c) => c[0].subject === HYPERSTACK_SPEND_ERROR_SUBJECT,
      ),
    ).toBe(true);
  });
});
