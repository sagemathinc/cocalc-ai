/*
 *  This file is part of CoCalc: Copyright © 2022 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { createTestAccount } from "@cocalc/server/purchases/test-data";
import createPurchase from "@cocalc/server/purchases/create-purchase";
import {
  createMonthStatements,
  createStatements,
  _TEST_,
} from "./create-statements";
import { toDecimal } from "@cocalc/util/money";
import { uuid } from "@cocalc/util/misc";
import { delay } from "awaiting";
import getStatements from "./get-statements";
import { _TEST_ as EMAIL_TEST } from "./email-new-statements";
import getPurchases from "../get-purchases";
import { before, after, getPool } from "@cocalc/server/test";
import * as authorityContext from "@cocalc/server/purchases/billing-authority/context";

beforeAll(async () => {
  await before({ noConat: true });
}, 15000);
afterAll(after);

describe("creates an account, then creates purchases and statements", () => {
  const account_id = uuid();

  it("creates an account, run statements and get none since no purchases", async () => {
    await createTestAccount(account_id);
    await createStatements({ time: new Date(Date.now() - 1), interval: "day" });
    const statements = await getStatements({
      account_id,
      limit: 1,
      interval: "day",
    });
    expect(statements.length).toBe(0);
  });

  it("add some purchases, run statements and check properties", async () => {
    // a credit of 10
    await createPurchase({
      account_id,
      service: "credit",
      description: { type: "credit" },
      client: null,
      cost: -10,
    });

    // a spend of 7
    await createPurchase({
      account_id,
      service: "student-pay",
      description: {} as any,
      client: null,
      cost: 7,
    });

    await delay(50); // so above purchase is on statement.
    await createStatements({ time: new Date(Date.now() - 1), interval: "day" });
    const statements = await getStatements({
      account_id,
      limit: 1,
      interval: "day",
    });
    expect(statements.length).toBe(1);
    expect(statements[0].num_charges).toBe(1);
    expect(toDecimal(statements[0].total_charges).toNumber()).toBe(7);
    expect(statements[0].num_credits).toBe(1);
    expect(toDecimal(statements[0].total_credits).toNumber()).toBe(-10);
    expect(toDecimal(statements[0].balance).toNumber()).toBe(3);

    const { purchases } = await getPurchases({
      account_id,
      day_statement_id: statements[0].id,
    });
    expect(purchases.length).toBe(2);
    const purchaseTotal = toDecimal(purchases[0].cost!).add(purchases[1].cost!);
    expect(purchaseTotal.toNumber()).toBe(-3);
  }, 15000);
});

describe("creates an account, then creates purchases and statements and ensures that there aren't multiple statements per day", () => {
  const account_id = uuid();

  it("creates an account", async () => {
    await createTestAccount(account_id);
  });

  let time;
  it("adds two purchases, make statement", async () => {
    // a credit of 10
    await createPurchase({
      account_id,
      service: "credit",
      description: { type: "credit" },
      client: null,
      cost: -10,
    });

    // a spend of 7
    await createPurchase({
      account_id,
      service: "student-pay",
      description: {} as any,
      client: null,
      cost: 7,
    });

    await delay(50); // so above purchase is on statement.
    time = new Date(Date.now() - 1); // 1ms ago
    await createStatements({ time, interval: "day" });
    const statements = await getStatements({
      account_id,
      limit: 10,
      interval: "day",
    });
    // there is 1 statement now:
    expect(statements.length).toBe(1);
  });

  it("add another credit and purchase", async () => {
    const id1 = await createPurchase({
      account_id,
      service: "credit",
      description: { type: "credit" },
      client: null,
      cost: -10,
    });
    const id2 = await createPurchase({
      account_id,
      service: "student-pay",
      description: {} as any,
      client: null,
      cost: 1,
    });
    // make it so the above purchases happened before cutoff time.
    const t = new Date(time.valueOf() - 50);
    await getPool().query("UPDATE purchases set time=$1 WHERE id=$2", [t, id1]);
    await getPool().query("UPDATE purchases set time=$1 WHERE id=$2", [t, id2]);
    _TEST_.lastCalled.clear();
    await createStatements({ time, interval: "day" });
    const statements = await getStatements({
      account_id,
      limit: 10,
      interval: "day",
    });
    // there is still only 1 statement:
    expect(statements.length).toBe(1);
  });
  it("What *should* happen is purchases id1,id2 should get put on the next statement with a different time", async () => {
    await delay(50);
    const time2 = new Date(Date.now() - 1); // 1ms ago
    _TEST_.lastCalled.clear();
    await createStatements({ time: time2, interval: "day" });
    const statements = await getStatements({
      account_id,
      limit: 10,
      interval: "day",
    });
    expect(statements.length).toBe(2);
  });
});

describe("monthly statements", () => {
  const account_id = uuid();

  it("creates monthly statements without per-account closing dates", async () => {
    await createTestAccount(account_id);
    await createPurchase({
      account_id,
      service: "credit",
      description: { type: "credit" },
      client: null,
      cost: -20,
    });
    await createPurchase({
      account_id,
      service: "student-pay",
      description: {} as any,
      client: null,
      cost: 4,
    });

    await delay(50);
    await createStatements({
      time: new Date(Date.now() - 1),
      interval: "month",
    });
    const statements = await getStatements({
      account_id,
      limit: 1,
      interval: "month",
    });
    expect(statements.length).toBe(1);
    expect(statements[0].num_charges).toBe(1);
    expect(toDecimal(statements[0].total_charges).toNumber()).toBe(4);
    expect(statements[0].num_credits).toBe(1);
    expect(toDecimal(statements[0].total_credits).toNumber()).toBe(-20);

    const { purchases } = await getPurchases({
      account_id,
      month_statement_id: statements[0].id,
    });
    expect(purchases.length).toBe(2);
  });
});

describe("bounded statement creation", () => {
  it("creates at most one account statement per invocation", async () => {
    const accounts = [uuid(), uuid()];
    for (const account_id of accounts) {
      await createTestAccount(account_id);
      await createPurchase({
        account_id,
        service: "student-pay",
        description: {},
        client: null,
        cost: 1,
      });
    }
    await delay(50);
    const time = new Date(Date.now() - 1);

    await createStatements({ time, interval: "day", max_statements: 1 });
    const first = await getPool().query(
      "SELECT COUNT(*)::INT AS count FROM statements WHERE interval='day' AND time=$1",
      [time],
    );
    expect(first.rows[0].count).toBe(1);

    await createStatements({ time, interval: "day", max_statements: 1 });
    const second = await getPool().query(
      "SELECT COUNT(*)::INT AS count FROM statements WHERE interval='day' AND time=$1",
      [time],
    );
    expect(second.rows[0].count).toBe(2);
  });
});

describe("month statements after the 1st", () => {
  it("catches up on a later day of the month, dated the 1st, in batches", async () => {
    // purchases from the previous month, and a maintenance round on the 20th
    // that the 1st's bounded runs didn't reach
    const accounts = [uuid(), uuid(), uuid()];
    for (const account_id of accounts) {
      await createTestAccount(account_id);
      await createPurchase({
        account_id,
        service: "student-pay",
        description: {},
        client: null,
        cost: 1,
      });
    }
    await getPool().query(
      "UPDATE purchases SET time='2025-12-20T12:00:00Z' WHERE account_id=ANY($1)",
      [accounts],
    );
    const now = new Date("2026-01-20T08:00:00Z");
    const statementsOf = async () =>
      (
        await getPool().query(
          "SELECT account_id, time FROM statements WHERE interval='month' AND account_id=ANY($1)",
          [accounts],
        )
      ).rows;

    await createMonthStatements({ now, max_statements: 2 });
    expect(await statementsOf()).toHaveLength(2);

    await createMonthStatements({ now, max_statements: 2 });
    const statements = await statementsOf();
    expect(statements.map((s) => s.account_id).sort()).toEqual(
      [...accounts].sort(),
    );
    for (const { time } of statements) {
      expect(time.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    }

    // nothing more to do: a later round makes no second statement
    await createMonthStatements({ now, max_statements: 2 });
    expect(await statementsOf()).toHaveLength(3);
  });
});

describe("emailing statements created after their cutoff", () => {
  it("selects a month statement created late, once, and not old or day ones", async () => {
    const [late, old, day] = [uuid(), uuid(), uuid()];
    for (const account_id of [late, old, day]) {
      await createTestAccount(account_id);
      await createPurchase({
        account_id,
        service: "student-pay",
        description: {},
        client: null,
        cost: 1,
      });
    }
    await getPool().query(
      "UPDATE purchases SET time='2026-02-10T12:00:00Z' WHERE account_id=ANY($1)",
      [[late, old]],
    );
    await getPool().query(
      "UPDATE purchases SET time='2026-03-10T12:00:00Z' WHERE account_id=$1",
      [day],
    );
    // a month statement created weeks after its cutoff (the 1st)
    await createMonthStatements({
      now: new Date("2026-03-20T08:00:00Z"),
      max_statements: 10,
    });
    // a day statement with an old cutoff, made now: daily ones keep the 24 hour rule
    await createStatements({
      time: new Date("2026-03-11T00:00:00Z"),
      interval: "day",
      max_statements: 10,
    });
    // a statement from before "created" existed
    await getPool().query(
      "UPDATE statements SET created=NULL WHERE account_id=$1 AND interval='month'",
      [old],
    );
    const selected = async () =>
      (await EMAIL_TEST.getRecentStatements(Number.POSITIVE_INFINITY))
        .filter((s) => [late, old, day].includes(s.account_id))
        .map((s) => `${s.interval}:${s.account_id}`);

    expect(await selected()).toEqual([`month:${late}`]);

    // once sent, it isn't sent again
    await getPool().query(
      "UPDATE statements SET last_sent=NOW() WHERE account_id=$1 AND interval='month'",
      [late],
    );
    expect(await selected()).toEqual([]);
  }, 30000);
});

describe("an account that can't get its statement doesn't block the others", () => {
  // purchases in a month of their own, so only these accounts are queued
  const now = new Date("2024-04-20T08:00:00Z");
  const monthStatements = async (accounts: string[]) =>
    (
      await getPool().query(
        "SELECT account_id, total_charges FROM statements WHERE interval='month' AND account_id=ANY($1)",
        [accounts],
      )
    ).rows;
  async function queue(times: string[]) {
    const accounts = times.map(() => uuid());
    for (const [i, account_id] of accounts.entries()) {
      await createTestAccount(account_id);
      await createPurchase({
        account_id,
        service: "student-pay",
        description: {},
        client: null,
        cost: 1,
      });
      await getPool().query(
        "UPDATE purchases SET time=$1 WHERE account_id=$2",
        [times[i], account_id],
      );
    }
    return accounts;
  }

  // Accounts these tests refuse (frozen fence or deleted).  Each refusal is
  // undone in a finally (unfrozen or undeleted), and afterAll removes every
  // trace, fence rows included, so nothing reaches later tests even if a test
  // failed.
  const refusedAccounts = new Set<string>();
  async function whileRefused(
    account_id: string,
    how: "frozen" | "deleted",
    f: () => Promise<void>,
  ) {
    refusedAccounts.add(account_id);
    if (how === "frozen") {
      await getPool().query(
        "INSERT INTO billing_authority_account_fences (account_id, frozen) VALUES ($1, TRUE)",
        [account_id],
      );
    } else {
      await getPool().query(
        "UPDATE accounts SET deleted=TRUE WHERE account_id=$1",
        [account_id],
      );
    }
    try {
      await f();
    } finally {
      // undo it the way production does: an unfrozen fence row stays, and
      // must not be refused
      await getPool().query(
        how === "frozen"
          ? "UPDATE billing_authority_account_fences SET frozen=FALSE WHERE account_id=$1"
          : "UPDATE accounts SET deleted=FALSE WHERE account_id=$1",
        [account_id],
      );
    }
  }
  async function allow(account_id: string) {
    await getPool().query(
      "DELETE FROM billing_authority_account_fences WHERE account_id=$1",
      [account_id],
    );
    await getPool().query(
      "UPDATE accounts SET deleted=FALSE WHERE account_id=$1",
      [account_id],
    );
  }
  afterAll(async () => {
    for (const account_id of refusedAccounts) {
      await allow(account_id);
    }
  });

  it("leaves out an account whose billing the authority refuses, then makes its statement once it is allowed again", async () => {
    // the refused account has the oldest purchase: it would be first in line
    const [refused, a, b] = await queue([
      "2024-03-01T00:00:00Z",
      "2024-03-02T00:00:00Z",
      "2024-03-03T00:00:00Z",
    ]);
    await whileRefused(refused, "deleted", async () => {
      await createMonthStatements({ now, max_statements: 2 });
      expect(
        (await monthStatements([refused, a, b]))
          .map((s) => s.account_id)
          .sort(),
      ).toEqual([a, b].sort());
    });
    await createMonthStatements({ now, max_statements: 2 });
    await createMonthStatements({ now, max_statements: 2 });
    // exactly one statement, with its purchase counted once
    const statements = await monthStatements([refused]);
    expect(statements).toHaveLength(1);
    expect(toDecimal(statements[0].total_charges).toNumber()).toBe(1);
  }, 30000);

  it("keeps a frozen account's purchases off statements until its billing is unfrozen", async () => {
    const [frozen, a] = await queue([
      "2024-03-07T00:00:00Z",
      "2024-03-08T00:00:00Z",
    ]);
    const linked = async () =>
      (
        await getPool().query(
          "SELECT count(*)::INT AS n FROM purchases WHERE account_id=$1 AND month_statement_id IS NOT NULL",
          [frozen],
        )
      ).rows[0].n;
    await whileRefused(frozen, "frozen", async () => {
      await createMonthStatements({ now, max_statements: 2 });
      await createMonthStatements({ now, max_statements: 2 });
      expect(
        (await monthStatements([frozen, a])).map((s) => s.account_id),
      ).toEqual([a]);
      expect(await linked()).toBe(0);
    });
    await createMonthStatements({ now, max_statements: 2 });
    expect(await monthStatements([frozen])).toHaveLength(1);
    expect(await linked()).toBe(1);
  }, 30000);

  it("skips an account whose statement fails, goes on with the next, and retries it later without counting anything twice", async () => {
    const [failing, a, b] = await queue([
      "2024-03-04T00:00:00Z",
      "2024-03-05T00:00:00Z",
      "2024-03-06T00:00:00Z",
    ]);
    const spy = jest
      .spyOn(authorityContext, "registerBillingAuthorityAccount")
      .mockImplementation(async (account_id: string) => {
        if (account_id === failing) throw Error("unexpected failure");
      });
    try {
      // the failure doesn't use up the round's statements
      await createMonthStatements({ now, max_statements: 2 });
      expect(
        (await monthStatements([failing, a, b]))
          .map((s) => s.account_id)
          .sort(),
      ).toEqual([a, b].sort());
      // set aside: a later round doesn't try it again right away
      spy.mockClear();
      await createMonthStatements({ now, max_statements: 2 });
      expect(spy).not.toHaveBeenCalledWith(failing);
    } finally {
      spy.mockRestore();
    }

    // later (the skip has expired), it succeeds: one statement, counted once
    _TEST_.skipped.clear();
    await createMonthStatements({ now, max_statements: 2 });
    await createMonthStatements({ now, max_statements: 2 });
    const statements = await monthStatements([failing]);
    expect(statements).toHaveLength(1);
    expect(toDecimal(statements[0].total_charges).toNumber()).toBe(1);
    const { rows } = await getPool().query(
      "SELECT count(*)::INT AS n FROM purchases WHERE account_id=$1 AND month_statement_id IS NOT NULL",
      [failing],
    );
    expect(rows[0].n).toBe(1);
  }, 30000);

  it("an account frozen over two month cutoffs gets one statement, at the latest cutoff, covering both months", async () => {
    // months of their own, before every other test's purchases
    const [frozen] = await queue(["2023-05-10T00:00:00Z"]);
    await createPurchase({
      account_id: frozen,
      service: "student-pay",
      description: {},
      client: null,
      cost: 2,
    });
    await getPool().query(
      "UPDATE purchases SET time='2023-06-10T00:00:00Z' WHERE account_id=$1 AND cost=2",
      [frozen],
    );
    // the June 1 and July 1 rounds pass while it is frozen
    await whileRefused(frozen, "frozen", async () => {
      await createMonthStatements({
        now: new Date("2023-06-20T08:00:00Z"),
        max_statements: 2,
      });
      await createMonthStatements({
        now: new Date("2023-07-20T08:00:00Z"),
        max_statements: 2,
      });
      expect(await monthStatements([frozen])).toHaveLength(0);
    });
    await createMonthStatements({
      now: new Date("2023-07-20T08:00:00Z"),
      max_statements: 2,
    });
    await createMonthStatements({
      now: new Date("2023-07-20T08:00:00Z"),
      max_statements: 2,
    });
    // no statement for June 1: one, dated July 1, with both months' purchases
    const { rows: statements } = await getPool().query(
      "SELECT id, time, total_charges, num_charges, balance FROM statements WHERE interval='month' AND account_id=$1",
      [frozen],
    );
    expect(statements).toHaveLength(1);
    expect(statements[0].time.toISOString()).toBe("2023-07-01T00:00:00.000Z");
    expect(toDecimal(statements[0].total_charges).toNumber()).toBe(3);
    expect(statements[0].num_charges).toBe(2);
    expect(toDecimal(statements[0].balance).toNumber()).toBe(-3);
    // each purchase on it exactly once
    const { rows: links } = await getPool().query(
      "SELECT month_statement_id FROM purchases WHERE account_id=$1",
      [frozen],
    );
    expect(links.map((r) => r.month_statement_id)).toEqual([
      statements[0].id,
      statements[0].id,
    ]);
  }, 30000);
});
