/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const queryMock = jest.fn();
const getBalanceMock = jest.fn();
const getAllOpenPaymentsMock = jest.fn();
const createPaymentIntentMock = jest.fn();
const sendMock = jest.fn();

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: (...args: any[]) => queryMock(...args) }),
}));

jest.mock("@cocalc/server/purchases/get-balance", () => ({
  __esModule: true,
  default: (...args: any[]) => getBalanceMock(...args),
}));

jest.mock("@cocalc/server/purchases/stripe/get-payments", () => ({
  getAllOpenPayments: (...args: any[]) => getAllOpenPaymentsMock(...args),
}));

jest.mock("@cocalc/server/purchases/stripe/create-payment-intent", () => ({
  __esModule: true,
  default: (...args: any[]) => createPaymentIntentMock(...args),
}));

jest.mock("@cocalc/server/purchases/statements/email-statement", () => ({
  getUser: jest.fn(async () => ({ name: "Test User" })),
}));

jest.mock("@cocalc/server/messages/send", () => ({
  __esModule: true,
  default: (...args: any[]) => sendMock(...args),
  support: jest.fn(async () => "Support"),
  url: jest.fn(async () => "https://example.test/settings/payments"),
}));

import maintainAutoBalance, { __test__ } from "./maintain-auto-balance";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const PERIODS = ["day", "week", "month"] as const;

function config(period: (typeof PERIODS)[number]) {
  return {
    trigger: 10,
    amount: 20,
    max_day: 100,
    max_week: 100,
    max_month: 100,
    period,
    enabled: true,
  };
}

describe("automatic deposit rolling limits", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getBalanceMock.mockResolvedValue(5);
    getAllOpenPaymentsMock.mockResolvedValue({ data: [] });
    createPaymentIntentMock.mockResolvedValue({});
    sendMock.mockResolvedValue(undefined);
  });

  it.each(PERIODS)(
    "allows a deposit that exactly reaches the %s limit",
    async (period) => {
      queryMock.mockResolvedValue({
        rows: [{ time: new Date(), cost: -80 }],
      });

      const result = await __test__.update({
        account_id: ACCOUNT_ID,
        auto_balance: config(period),
      });

      expect(createPaymentIntentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          account_id: ACCOUNT_ID,
          allowedPaymentMethodTypes: ["card"],
          lineItems: [
            expect.objectContaining({
              amount: 20,
            }),
          ],
        }),
      );
      expect(result.status?.[period]).toBe(100);
    },
  );

  it.each(PERIODS)(
    "rejects a deposit that would exceed the %s limit",
    async (period) => {
      queryMock.mockResolvedValue({
        rows: [{ time: new Date(), cost: -81 }],
      });

      const result = await __test__.update({
        account_id: ACCOUNT_ID,
        auto_balance: config(period),
      });

      expect(createPaymentIntentMock).not.toHaveBeenCalled();
      expect(result.status).toBeUndefined();
      expect(result.reason).toContain("threshold of $100.00 would be exceeded");
    },
  );
});

describe("a round that handles only some of the accounts", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  const C = "33333333-3333-4333-8333-333333333333";
  let auto_balances: { [account_id: string]: any };

  // The accounts whose balance is low, and what is written back.
  beforeEach(() => {
    jest.clearAllMocks();
    auto_balances = { [A]: config("day"), [B]: config("day") };
    getBalanceMock.mockResolvedValue(5);
    getAllOpenPaymentsMock.mockResolvedValue({ data: [] });
    createPaymentIntentMock.mockResolvedValue({});
    sendMock.mockResolvedValue(undefined);
    queryMock.mockImplementation(async (sql: string, params: any[] = []) => {
      if (sql.includes("UPDATE")) {
        const [account_id, reason] = params;
        const time = sql.includes("'time'") ? params.at(-1) : undefined;
        Object.assign(auto_balances[account_id], {
          reason,
          ...(time != null ? { time } : {}),
        });
        return { rows: [] };
      }
      if (sql.includes("purchases.cost IS NULL")) return { rows: [] };
      if (sql.includes("service='auto-credit'")) {
        // A is at its limit
        return {
          rows: params[0] === A ? [{ time: new Date(), cost: -100 }] : [],
        };
      }
      return {
        rows: Object.entries(auto_balances)
          .filter(
            ([account_id, { enabled }]) =>
              enabled && (params.length == 0 || params[0] === account_id),
          )
          .map(([account_id, auto_balance]) => ({
            account_id,
            auto_balance: { ...auto_balance },
          })),
      };
    });
  });

  const deposits = () =>
    createPaymentIntentMock.mock.calls.map(([{ account_id }]) => account_id);

  it("goes on with the next account when the first is at its limit", async () => {
    await maintainAutoBalance({ max_accounts: 1 });
    expect(auto_balances[A].reason).toContain("would be exceeded");
    expect(deposits()).toEqual([]);
    await maintainAutoBalance({ max_accounts: 1 });
    expect(deposits()).toEqual([B]);
  });

  it("goes on with the next account when the first gives an error", async () => {
    getBalanceMock.mockImplementation(async ({ account_id }) => {
      if (account_id === A) throw new Error("x".repeat(5000));
      return 5;
    });
    await maintainAutoBalance({ max_accounts: 1 });
    expect(auto_balances[A].reason).toMatch(/^ERROR: /);
    expect(auto_balances[A].reason.length).toBe(1024);
    await maintainAutoBalance({ max_accounts: 1 });
    expect(deposits()).toEqual([B]);
  });

  it("takes the longest not tried first, and before it who was never tried", async () => {
    auto_balances = {
      [A]: { ...config("day"), time: 2000 },
      [B]: { ...config("day"), time: 1000 },
      [C]: config("day"),
    };
    await maintainAutoBalance({ max_accounts: 2 });
    expect(deposits()).toEqual([C, B]);
  });

  it("handles several accounts, and one deposit that fails doesn't stop it", async () => {
    auto_balances = { [B]: config("day"), [C]: config("day") };
    createPaymentIntentMock.mockRejectedValueOnce(new Error("card declined"));
    await maintainAutoBalance({ max_accounts: 25 });
    expect(deposits()).toEqual([B, C]);
    expect(auto_balances[B].reason).toContain("card declined");
    expect(auto_balances[C].reason).toContain("Deposit");
  });

  it("uses the settings that an account has when it is its turn", async () => {
    const D = "44444444-4444-4444-8444-444444444444";
    auto_balances = {
      [B]: config("day"),
      [C]: config("day"),
      [D]: config("day"),
    };
    createPaymentIntentMock.mockImplementationOnce(async () => {
      // During the first deposit, one person switches it off, and another one
      // wants smaller deposits.
      auto_balances[C].enabled = false;
      auto_balances[D].amount = 15;
    });
    await maintainAutoBalance({ max_accounts: 25 });
    expect(deposits()).toEqual([B, D]);
    expect(createPaymentIntentMock.mock.calls[1][0].lineItems[0].amount).toBe(
      15,
    );
    expect(auto_balances[C].reason).toBeUndefined();
  });

  it("starts with no further account when the time is up", async () => {
    auto_balances = { [B]: config("day"), [C]: config("day") };
    const now = jest.spyOn(Date, "now");
    try {
      let t = 1_000_000;
      now.mockImplementation(() => t);
      createPaymentIntentMock.mockImplementation(async () => {
        t += 30_000;
      });
      await maintainAutoBalance({ max_accounts: 25, max_ms: 30_000 });
      expect(deposits()).toEqual([B]);
      await maintainAutoBalance({ max_accounts: 25, max_ms: 30_000 });
      expect(deposits()).toEqual([B, C]);
    } finally {
      now.mockRestore();
    }
  });
});
