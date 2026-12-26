/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const createPaymentIntentMock = jest.fn();

jest.mock("@cocalc/server/purchases/get-balance", () => ({
  __esModule: true,
  default: jest.fn(async () => 5),
}));
jest.mock("@cocalc/server/purchases/stripe/get-payments", () => ({
  getAllOpenPayments: jest.fn(async () => ({ data: [] })),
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
  default: jest.fn(),
  support: jest.fn(async () => "Support"),
  url: jest.fn(async () => "https://example.test/settings/payments"),
}));

import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import maintainAutoBalance from "./maintain-auto-balance";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

beforeAll(async () => {
  await initEphemeralDatabase({});
}, 60_000);

afterAll(async () => {
  await getPool().end();
});

beforeEach(async () => {
  createPaymentIntentMock.mockReset();
  await getPool().query("DELETE FROM billing_authority_account_fences");
  await getPool().query("DELETE FROM accounts");
  for (const account_id of [FIRST, SECOND]) {
    await getPool().query(
      "INSERT INTO accounts (account_id, email_address, balance, auto_balance) VALUES ($1, $2, 5, $3)",
      [
        account_id,
        `${account_id}@example.com`,
        {
          trigger: 10,
          amount: 20,
          max_day: 100,
          max_week: 100,
          max_month: 100,
          period: "day",
          enabled: true,
        },
      ],
    );
  }
});

const deposits = () =>
  createPaymentIntentMock.mock.calls.map(([{ account_id }]) => account_id);

it("makes a deposit for each account that needs one", async () => {
  await maintainAutoBalance({ max_accounts: 25 });
  expect(deposits()).toEqual([FIRST, SECOND]);
});

it.each([
  `UPDATE accounts SET auto_balance = auto_balance || '{"enabled":false}' WHERE account_id=$1`,
  "UPDATE accounts SET auto_balance = NULL WHERE account_id=$1",
  "UPDATE accounts SET banned = TRUE WHERE account_id=$1",
  "UPDATE accounts SET deleted = TRUE WHERE account_id=$1",
  `INSERT INTO billing_authority_account_fences (account_id, frozen) VALUES ($1, TRUE)
     ON CONFLICT (account_id) DO UPDATE SET frozen = TRUE`,
])(
  "makes none for an account that changes during the round: %s",
  async (sql) => {
    createPaymentIntentMock.mockImplementationOnce(async () => {
      await getPool().query(sql, [SECOND]);
    });
    await maintainAutoBalance({ max_accounts: 25 });
    expect(deposits()).toEqual([FIRST]);
  },
);
