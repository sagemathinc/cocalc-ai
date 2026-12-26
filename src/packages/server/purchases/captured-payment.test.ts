/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import getPool from "@cocalc/database/pool";
import isValidAccount from "@cocalc/server/accounts/is-valid-account";
import { before, after } from "@cocalc/server/test";
import {
  recordCapturedPayment,
  fulfillCapturedPayment,
  releaseCapturedPayment,
} from "./captured-payment";
import { applyMembershipChange } from "./membership-change";
import createCredit from "./create-credit";
import getBalance from "./get-balance";
import getSpendableBalance from "./get-spendable-balance";
import { createTestMembershipTier } from "./test-data";
import { purchaseMembershipPackages } from "./membership-package";
import { resolveMembershipPackageQuote } from "@cocalc/server/membership/packages";
import { isPurchaseAllowed } from "./is-purchase-allowed";
import {
  MEMBERSHIP_CHANGE,
  MEMBERSHIP_PACKAGE_PURCHASE,
} from "@cocalc/util/db-schema/purchases";
import {
  withFundingAccountTransaction,
  reserveAccountFundingBacking,
} from "../compute/funding/backing";

const tier = `captured-${randomUUID()}`;
beforeAll(async () => {
  await before({ noConat: true });
  await createTestMembershipTier({
    id: tier,
    team_visible: true,
    price_monthly: 20,
  });
}, 60_000);
afterAll(after);

async function fixture() {
  const account_id = randomUUID();
  await getPool().query("INSERT INTO accounts (account_id) VALUES ($1)", [
    account_id,
  ]);
  return {
    account_id,
    payment_id: `pi_${randomUUID()}`,
    purpose: MEMBERSHIP_PACKAGE_PURCHASE,
    amount: 50,
    request: { tier, quantity: 2 },
  };
}

describe("captured payment fulfillment", () => {
  it("does not cache uncommitted accounts during transactional credit creation", async () => {
    const account_id = randomUUID();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO accounts (account_id) VALUES ($1)", [
        account_id,
      ]);
      await createCredit({ account_id, amount: 50, client });
      expect(await isValidAccount(account_id, client)).toBe(true);
      expect(
        (
          await isPurchaseAllowed({
            account_id,
            client,
            service: "membership",
            cost: 20,
          })
        ).allowed,
      ).toBe(true);
      await client.query(
        "UPDATE membership_tiers SET price_monthly=17 WHERE id=$1",
        [tier],
      );
      const quote = await resolveMembershipPackageQuote(
        {
          type: "membership-package",
          kind: "team",
          membership_class: tier,
          interval: "month",
          seat_count: 1,
        },
        client,
      );
      expect(quote.total_price).toBe(17);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await isValidAccount(account_id)).toBe(false);
  });
  it("posts credit and its reservation atomically, rejecting changed replay terms", async () => {
    const f = await fixture();
    const first = await recordCapturedPayment(f);
    expect((await recordCapturedPayment(f)).credit_id).toBe(first.credit_id);
    expect(Number(await getBalance(f))).toBe(50);
    expect(Number(await getSpendableBalance(f))).toBe(0);
    for (const change of [
      { amount: 51 },
      { purpose: "other" },
      { request: { tier, quantity: 3 } },
      { account_id: (await fixture()).account_id },
    ]) {
      await expect(recordCapturedPayment({ ...f, ...change })).rejects.toThrow(
        /terms do not match/,
      );
    }
    await expect(
      withFundingAccountTransaction(f.account_id, (client) =>
        reserveAccountFundingBacking(client, {
          payer_account_id: f.account_id,
          source_kind: "course-pool",
          source_id: randomUUID(),
          lane: "prepaid",
          authorized_usd: "1",
          capacity_usd: "50",
        }),
      ),
    ).rejects.toMatchObject({ code: "insufficient_funding" });
    await expect(
      fulfillCapturedPayment(
        { ...f, account_id: (await fixture()).account_id },
        async () => null,
      ),
    ).rejects.toThrow(/not found/);
  });

  it("rolls back products with failed fulfillment and replays the committed bundle result", async () => {
    const f = await fixture();
    await recordCapturedPayment(f);
    const buy = (client) =>
      purchaseMembershipPackages({
        account_id: f.account_id,
        fulfillment_id: f.payment_id,
        client,
        amount: 50,
        products: [1, 2].map(() => ({
          type: "membership-package" as const,
          kind: "team" as const,
          membership_class: tier,
          interval: "month" as const,
          seat_count: 1,
        })),
      });
    await expect(
      fulfillCapturedPayment(f, async (client) => {
        await buy(client);
        throw Error("fail after products");
      }),
    ).rejects.toThrow("fail after products");
    expect(Number(await getBalance(f))).toBe(50);
    expect(Number(await getSpendableBalance(f))).toBe(0);
    expect(
      (
        await getPool().query(
          "SELECT id FROM membership_packages WHERE owner_account_id=$1",
          [f.account_id],
        )
      ).rows,
    ).toHaveLength(0);
    const result = await fulfillCapturedPayment(f, buy);
    expect(result).toHaveLength(2);
    const replay = jest.fn();
    expect(await fulfillCapturedPayment(f, replay)).toEqual(result);
    expect(replay).not.toHaveBeenCalled();
    expect(Number(await getBalance(f))).toBe(10);
    expect(Number(await getSpendableBalance(f))).toBe(10);
    expect((await recordCapturedPayment(f)).state).toBe("fulfilled");
  });

  it("releases the money of a second payment for the same membership, and never buys it later", async () => {
    const first = {
      ...(await fixture()),
      purpose: MEMBERSHIP_CHANGE,
      amount: 20,
    };
    const { account_id } = first;
    const second = { ...first, payment_id: `pi_${randomUUID()}` };
    const buy = (client) =>
      applyMembershipChange({
        account_id,
        targetClass: tier,
        interval: "month",
        paymentAmount: 20,
        client,
        billingReadiness: {
          hasBillingDetails: true,
          hasPaymentMethod: true,
        } as any,
      });
    await recordCapturedPayment(first);
    await fulfillCapturedPayment(first, buy);
    await recordCapturedPayment(second);
    await expect(fulfillCapturedPayment(second, buy)).rejects.toMatchObject({
      code: "membership_change_refused",
    });
    expect(Number(await getSpendableBalance({ account_id }))).toBe(0);

    await releaseCapturedPayment({ ...second, reason: "already subscribed" });
    expect(Number(await getBalance({ account_id }))).toBe(20);
    expect(Number(await getSpendableBalance({ account_id }))).toBe(20);

    // the membership ends, and the payment is processed once more
    await getPool().query(
      "UPDATE subscriptions SET status='canceled', current_period_end=NOW() - INTERVAL '1 day' WHERE account_id=$1",
      [account_id],
    );
    const again = jest.fn(buy);
    await expect(fulfillCapturedPayment(second, again)).rejects.toMatchObject({
      code: "captured_payment_released",
      message: "already subscribed",
    });
    expect(again).not.toHaveBeenCalled();
    expect(Number(await getSpendableBalance({ account_id }))).toBe(20);

    // one that was delivered can't be released
    await releaseCapturedPayment({ ...first, reason: "too late" });
    await expect(fulfillCapturedPayment(first, again)).resolves.toMatchObject({
      target_class: tier,
    });
  });

  it("does not reinterpret previously posted legacy credit as a new pending purchase", async () => {
    const f = await fixture();
    await createCredit({
      account_id: f.account_id,
      amount: f.amount,
      invoice_id: f.payment_id,
    });
    await expect(recordCapturedPayment(f)).rejects.toThrow(
      /reconcile before retrying/,
    );
    expect(Number(await getBalance(f))).toBe(50);
    expect(Number(await getSpendableBalance(f))).toBe(50);
  });

  const concurrentTest =
    process.env.COCALC_TEST_USE_PGLITE === "1" ? it.skip : it;
  concurrentTest(
    "posts and fulfills once across competing workers",
    async () => {
      const f = await fixture();
      const credits = await Promise.all([
        recordCapturedPayment(f),
        recordCapturedPayment(f),
      ]);
      expect(credits[0].credit_id).toBe(credits[1].credit_id);
      const fulfill = jest.fn(async (client) => {
        await client.query(
          "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,20,'membership',NOW())",
          [f.account_id],
        );
        return { completed: true };
      });
      const results = await Promise.all([
        fulfillCapturedPayment(f, fulfill),
        fulfillCapturedPayment(f, fulfill),
      ]);
      expect(results).toEqual([{ completed: true }, { completed: true }]);
      expect(fulfill).toHaveBeenCalledTimes(1);
      expect(Number(await getSpendableBalance(f))).toBe(30);
    },
  );

  // The second one starts when the first has done everything except its commit.
  concurrentTest.each(["release", "fulfill"] as const)(
    "either releases or fulfills a payment, also at the same moment (%s first)",
    async (first) => {
      const f = await fixture();
      await recordCapturedPayment(f);
      const deliver = jest.fn(async (client) => {
        await client.query(
          "INSERT INTO purchases (account_id,cost,service,time) VALUES ($1,20,'membership',NOW())",
          [f.account_id],
        );
        return { completed: true };
      });
      const release = async () =>
        await releaseCapturedPayment({ ...f, reason: "not deliverable" });
      const fulfill = async () => await fulfillCapturedPayment(f, deliver);

      let second: Promise<PromiseSettledResult<unknown>[]> | undefined;
      const pool = getPool();
      const connect = pool.connect.bind(pool);
      const spy = jest
        .spyOn(pool, "connect")
        .mockImplementationOnce(async () => {
          const client = await connect();
          const query = client.query;
          client.query = (async (...args) => {
            if (args[0] !== "COMMIT") return await query.apply(client, args);
            client.query = query;
            second = Promise.allSettled([
              first === "release" ? fulfill() : release(),
            ]);
            const deadline = Date.now() + 5000;
            while (
              !(
                await client.query(
                  "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))",
                )
              ).rows.length
            ) {
              if (Date.now() > deadline)
                throw Error("the second one did not wait for the first");
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            return await client.query("COMMIT");
          }) as any;
          return client;
        });
      try {
        if (first === "release") {
          await release();
          expect(await second).toMatchObject([
            {
              status: "rejected",
              reason: {
                code: "captured_payment_released",
                message: "not deliverable",
              },
            },
          ]);
          expect(deliver).not.toHaveBeenCalled();
          expect(Number(await getSpendableBalance(f))).toBe(50);
        } else {
          expect(await fulfill()).toEqual({ completed: true });
          expect(await second).toMatchObject([{ status: "fulfilled" }]);
          // what was delivered stays recorded, and isn't delivered again
          expect(await fulfill()).toEqual({ completed: true });
          expect(deliver).toHaveBeenCalledTimes(1);
          expect(Number(await getSpendableBalance(f))).toBe(30);
        }
      } finally {
        spy.mockRestore();
        await second;
      }
    },
    20_000,
  );
});
