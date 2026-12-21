import maintainSubscriptions from "./maintain-subscriptions";
import * as notificationsCore from "@cocalc/database/postgres/notifications-core";
import getPool, { initEphemeralDatabase } from "@cocalc/database/pool";
import { before, after } from "@cocalc/server/test";
import { uuid } from "@cocalc/util/misc";
import dayjs from "dayjs";
import {
  createTestAccount,
  createTestMembershipSubscription,
} from "./test-data";
import {
  formatPaymentActionDate,
  formatRenewalDate,
} from "./subscription-renewal-notice";

const mockCreateSubscriptionPayment = jest.fn();
const mockGetBillingReadiness = jest.fn();
const mockGetServerSettings = jest.fn();
const mockGetTotalBalance = jest.fn();
const mockSend = jest.fn();
const mockUrl = jest.fn();

const SUPPORT_ACCOUNT_ID = "99999999-9999-4999-8999-999999999999";
jest.mock("@cocalc/server/messages/support-account", () => ({
  __esModule: true,
  getSupportAccountId: async () => SUPPORT_ACCOUNT_ID,
}));

jest.mock("./stripe/create-subscription-payment", () => ({
  __esModule: true,
  default: (...args: any[]) => mockCreateSubscriptionPayment(...args),
}));

jest.mock("./stripe/billing-readiness", () => ({
  getBillingReadiness: (...args: any[]) => mockGetBillingReadiness(...args),
}));

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: (...args: any[]) => mockGetServerSettings(...args),
}));

jest.mock("./get-balance", () => ({
  __esModule: true,
  default: jest.fn(),
  getTotalBalance: (...args: any[]) => mockGetTotalBalance(...args),
}));

jest.mock("@cocalc/server/messages/send", () => ({
  __esModule: true,
  default: (...args: any[]) => mockSend(...args),
  url: (...args: any[]) => mockUrl(...args),
}));

beforeAll(async () => {
  await before({ noConat: true });
}, 15000);
afterAll(after);

describe("test maintainSubscriptions", () => {
  beforeEach(async () => {
    await getPool().query("DELETE FROM subscriptions");
    mockCreateSubscriptionPayment.mockReset().mockResolvedValue(undefined);
    mockGetBillingReadiness.mockReset().mockResolvedValue({
      hasBillingDetails: true,
      hasPaymentMethod: true,
    });
    mockGetServerSettings.mockReset().mockResolvedValue({
      site_name: "CoCalc",
      support_account_id: uuid(),
      subscription_maintenance: { renewal_mode: "active" },
    });
    mockGetTotalBalance.mockReset().mockResolvedValue(0);
    mockSend.mockReset().mockResolvedValue(undefined);
    mockUrl.mockReset().mockImplementation(async (path) => path);
  });

  it("run maintainSubscriptions once and it doesn't crash", async () => {
    try {
      await maintainSubscriptions();
    } catch (_) {
      // rare case that some muck left in database due to half-failed tests, so clean up
      // once and try again.  A little iffy do to tests running in parallel, but should
      // never happen if there is a clean slate.
      await initEphemeralDatabase({ reset: true });
      await maintainSubscriptions();
    }
  });

  it("fails closed for missing or invalid renewal modes", async () => {
    const { __test__ } = await import("./subscription-renewal-worker");

    expect(__test__.parseRenewalMode(undefined)).toBe("disabled");
    expect(__test__.parseRenewalMode("unexpected")).toBe("disabled");
    expect(__test__.parseRenewalMode("schedule-only")).toBe("schedule-only");
    expect(__test__.parseRenewalMode("active")).toBe("active");
  });

  it("does not create renewal payments before the subscription period ends", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    await createTestMembershipSubscription(account_id, {
      end: dayjs().add(2, "days").toDate(),
    });

    const { createPayments } = await import("./maintain-subscriptions");
    await createPayments();

    expect(mockCreateSubscriptionPayment).not.toHaveBeenCalled();
  });

  it("does not schedule or process renewals while disabled", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    const { subscription_id } = await createTestMembershipSubscription(
      account_id,
      {
        start: dayjs().subtract(1, "month").toDate(),
        end: dayjs().subtract(1, "minute").toDate(),
      },
    );
    await getPool().query(
      "DELETE FROM subscription_renewal_attempts WHERE subscription_id=$1",
      [subscription_id],
    );
    mockGetServerSettings.mockResolvedValue({ subscription_maintenance: {} });

    const { createPayments } = await import("./maintain-subscriptions");
    await createPayments();

    expect(mockCreateSubscriptionPayment).not.toHaveBeenCalled();
    const { rows } = await getPool().query(
      "SELECT id FROM subscription_renewal_attempts WHERE subscription_id=$1",
      [subscription_id],
    );
    expect(rows).toEqual([]);
  });

  it("schedules but does not process renewals in schedule-only mode", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    const { subscription_id } = await createTestMembershipSubscription(
      account_id,
      {
        start: dayjs().subtract(1, "month").toDate(),
        end: dayjs().subtract(1, "minute").toDate(),
      },
    );
    await getPool().query(
      "DELETE FROM subscription_renewal_attempts WHERE subscription_id=$1",
      [subscription_id],
    );
    mockGetServerSettings.mockResolvedValue({
      subscription_maintenance: { renewal_mode: "schedule-only" },
    });

    const { createPayments } = await import("./maintain-subscriptions");
    await createPayments();

    expect(mockCreateSubscriptionPayment).not.toHaveBeenCalled();
    const { rows } = await getPool().query(
      `SELECT state
         FROM subscription_renewal_attempts
        WHERE subscription_id=$1`,
      [subscription_id],
    );
    expect(rows).toEqual([{ state: "scheduled" }]);
  });

  it("creates renewal payments when the subscription period has ended", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    const { subscription_id } = await createTestMembershipSubscription(
      account_id,
      {
        start: dayjs().subtract(1, "month").toDate(),
        end: dayjs().subtract(1, "minute").toDate(),
      },
    );

    const { createPayments } = await import("./maintain-subscriptions");
    await createPayments();

    expect(mockCreateSubscriptionPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id,
        renewal_attempt_id: expect.any(String),
        subscription_id,
      }),
    );
  });

  it("keeps an internal renewal error pending for retry", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    const { subscription_id } = await createTestMembershipSubscription(
      account_id,
      {
        start: dayjs().subtract(1, "month").toDate(),
        end: dayjs().subtract(1, "minute").toDate(),
      },
    );
    mockCreateSubscriptionPayment.mockRejectedValueOnce(
      new Error("Stripe is temporarily unavailable"),
    );

    const { createPayments } = await import("./maintain-subscriptions");
    await createPayments();

    const { rows } = await getPool().query(
      `SELECT s.status, a.state, a.lease_expires_at,
              a.next_attempt_at > NOW() AS retry_later, a.last_error
         FROM subscriptions s
         JOIN subscription_renewal_attempts a ON a.subscription_id=s.id
        WHERE s.id=$1`,
      [subscription_id],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        last_error: expect.stringContaining(
          "Stripe is temporarily unavailable",
        ),
        lease_expires_at: null,
        retry_later: true,
        state: "processing",
        status: "active",
      }),
    ]);
  });

  async function reminderNotices(account_id: string) {
    const { rows } = await getPool().query(
      `SELECT t.dedupe_key, e.payload_json->>'notice_type' AS notice_type,
              (SELECT count(*)::INT FROM notification_target_outbox o
                WHERE o.notification_id = t.notification_id) AS outbox
         FROM notification_targets t
         JOIN notification_events e ON e.event_id = t.event_id
        WHERE t.target_account_id=$1 AND t.dedupe_key LIKE 'renewal-reminder:%'`,
      [account_id],
    );
    return rows;
  }

  async function dueSubscription(days = 5) {
    const account_id = uuid();
    await createTestAccount(account_id);
    const current_period_end = dayjs().add(days, "days").toDate();
    const { subscription_id: id } = await createTestMembershipSubscription(
      account_id,
      {
        cost: 72,
        end: current_period_end,
        interval: "year",
      },
    );
    return { account_id, current_period_end, id };
  }

  it("sends renewal reminders with renewal and payment action dates", async () => {
    const { account_id, current_period_end } = await dueSubscription();
    const { sendUpcomingRenewalNotifications } =
      await import("./maintain-subscriptions");
    await sendUpcomingRenewalNotifications();

    // the billing notice (what gets emailed), exactly once, with its outbox row
    const notices = await reminderNotices(account_id);
    expect(notices).toHaveLength(1);
    expect(notices[0].notice_type).toBe("billing_subscription_renewal");
    expect(notices[0].outbox).toBe(1);
    // and the same text in the inbox, as a plain message (no second notice)
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].from_id).toBe(SUPPORT_ACCOUNT_ID);
    expect(mockSend.mock.calls[0][0].to_ids).toEqual([account_id]);
    const body = mockSend.mock.calls[0][0].body;
    expect(body).toContain(formatRenewalDate(current_period_end));
    expect(body).toContain(formatPaymentActionDate(current_period_end));
    expect(body).toContain("Your payment method will be charged on or after");
    expect(body).not.toContain("two days from now");
    expect(body).not.toContain("days before");

    // running again (or retrying after an inbox failure) sends nothing more
    mockSend.mockRejectedValueOnce(new Error("inbox down"));
    await sendUpcomingRenewalNotifications();
    expect(await reminderNotices(account_id)).toHaveLength(1);
  });

  it("a failed notice stamps nothing, backs off, and doesn't block later subscribers", async () => {
    const first = await dueSubscription(2);
    const second = await dueSubscription(5);
    const create = notificationsCore.createNotificationEventGraphInTransaction;
    const spy = jest
      .spyOn(notificationsCore, "createNotificationEventGraphInTransaction")
      .mockImplementation(async (opts: any) => {
        if (opts.input.targets[0].target_account_id === first.account_id) {
          throw new Error("target bay unreachable");
        }
        return await create(opts);
      });
    const { sendUpcomingRenewalNotifications } =
      await import("./maintain-subscriptions");
    try {
      // one failure is reported once for the run, after the others are done
      await expect(sendUpcomingRenewalNotifications()).rejects.toThrow(
        /1 renewal reminder failed \(subscription ids \d+\)/,
      );
      expect(await reminderNotices(first.account_id)).toHaveLength(0);
      expect(await reminderNotices(second.account_id)).toHaveLength(1);
      const { rows } = await getPool().query(
        "SELECT renewal_email, renewal_reminder_retry_at > NOW() AS backing_off FROM subscriptions WHERE id=$1",
        [first.id],
      );
      expect(rows[0].renewal_email).toBeNull();
      expect(rows[0].backing_off).toBe(true);
      // within the backoff, the failing subscription isn't tried again
      spy.mockClear();
      await sendUpcomingRenewalNotifications();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    // after the backoff it succeeds, once
    await getPool().query(
      "UPDATE subscriptions SET renewal_reminder_retry_at=NOW() - INTERVAL '1 minute' WHERE id=$1",
      [first.id],
    );
    await sendUpcomingRenewalNotifications();
    await sendUpcomingRenewalNotifications();
    expect(await reminderNotices(first.account_id)).toHaveLength(1);
    expect(await reminderNotices(second.account_id)).toHaveLength(1);
  });
});
