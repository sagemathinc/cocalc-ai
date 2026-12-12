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
  hyperstackSpendLimits,
  hyperstackSpendProblems,
  runHyperstackSpendCheck,
  runsHyperstackSpendMonitor,
  startHyperstackSpendMonitor,
  type HyperstackSpendSnapshot,
} from "./hyperstack-spend-monitor";

const quiet: HyperstackSpendSnapshot = {
  credit: -20,
  threshold: -10000,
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
    expect(hyperstackSpendProblems({ ...quiet, credit: -9000.01 }, {})).toEqual(
      [
        "The balance is within 10% of Hyperstack's limit of -$10000.00; at the limit Hyperstack refuses new VMs.",
      ],
    );
    expect(hyperstackSpendProblems({ ...quiet, credit: -8999 }, {})).toEqual(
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
  it("keeps the status and a short message, never a key or headers", () => {
    const err = Object.assign(
      new Error(`Request failed with status code 401 api_key=${FAKE_KEY}`),
      {
        response: {
          status: 401,
          data: { secret: FAKE_KEY },
          config: { headers: { api_key: FAKE_KEY } },
        },
        config: { headers: { api_key: FAKE_KEY } },
      },
    );
    const text = hyperstackSpendErrorText(err);
    expect(text).toMatch(/^HTTP 401: Request failed with status code 401/);
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain(FAKE_KEY.slice(4, 30));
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
