import maintainSubscriptions from "./maintain-subscriptions";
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

  it("sends renewal reminders with renewal and payment action dates", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    const current_period_end = dayjs().add(5, "days").toDate();
    await createTestMembershipSubscription(account_id, {
      cost: 72,
      end: current_period_end,
      interval: "year",
    });

    const { sendUpcomingRenewalNotifications } =
      await import("./maintain-subscriptions");
    await sendUpcomingRenewalNotifications();

    expect(mockSend).toHaveBeenCalledTimes(1);
    // a system notice (no explicit sender), so it is also emailed
    expect(mockSend.mock.calls[0][0].from_id).toBeUndefined();
    expect(mockSend.mock.calls[0][0].noticeType).toBe(
      "billing_subscription_renewal",
    );
    expect(mockSend.mock.calls[0][0].requireAccountNoticeDelivery).toBe(true);
    expect(mockSend.mock.calls[0][0].to_ids).toEqual([account_id]);
    const body = mockSend.mock.calls[0][0].body;
    expect(body).toContain(formatRenewalDate(current_period_end));
    expect(body).toContain(formatPaymentActionDate(current_period_end));
    expect(body).toContain("Your payment method will be charged on or after");
    expect(body).not.toContain("two days from now");
    expect(body).not.toContain("days before");
  });
});
