/*
Functions for interfacing with the purchases functionality.

Some of these are only used by the nextjs app!
*/

import api0 from "@cocalc/frontend/client/api";
import type {
  AccountBillingSummary,
  Purchase,
  Reason,
  Service,
} from "@cocalc/util/db-schema/purchases";
import LRU from "lru-cache";
import type { Subscription } from "@cocalc/util/db-schema/subscriptions";
import type { Interval, Statement } from "@cocalc/util/db-schema/statements";
import type {
  ClaimableMembershipPackage,
  MembershipClass,
  MembershipPackageAssignment,
  MembershipPackageDetails,
  MembershipPackageKind,
  MembershipPackageQuote,
  SiteLicenseAffiliationReverificationSeat,
  SiteLicenseAffiliationReverificationUserStatus,
  SiteLicenseManagerRole,
  SiteLicensePoolAccountSearchResult,
  SiteLicenseOverview,
  SiteLicensePoolConfig,
  SiteLicensePoolRequest,
  TeamLicenseOverview,
  TeamLicenseQuote,
  EducatorOffers,
} from "@cocalc/conat/hub/api/purchases";
import { hoursInInterval } from "@cocalc/util/stripe/timecalcs";
import { toDecimal, type MoneyValue } from "@cocalc/util/money";
import type {
  PaymentIntentSecret,
  PaymentIntentCancelReason,
  CheckoutSessionSecret,
  CheckoutSessionOptions,
  CustomerSessionSecret,
  StripeData,
  PaymentMethodData,
  LineItem,
} from "@cocalc/util/stripe/types";
import throttle from "@cocalc/util/api/throttle";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import type { AutoBalanceConfig } from "@cocalc/util/db-schema/accounts";

async function api(endpoint: string, args?: object, noThrottle?: boolean) {
  if (!noThrottle) {
    throttle({ endpoint });
  }
  return await api0(endpoint, args);
}

async function getPurchasesHubRpc() {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return webapp_client.conat_client.hub.purchases;
}

// We cache some results below using this cache, since they are general settings
// that rarely change, and it is nice to not have to worry about how often
// we call them.
const _longCache = new LRU<string, any>({
  ttl: 15 * 60 * 1000,
  max: 100,
});

function longCache(f, name) {
  return reuseInFlight(async (...args) => {
    const key = `${name}-${JSON.stringify(args)}`;
    if (_longCache.has(key)) {
      return _longCache.get(key);
    }
    const value = await f(...args);
    _longCache.set(key, value);
    return value;
  });
}

const _shortCache = new LRU<string, any>({
  ttl: 3 * 1000,
  max: 100,
});

function shortCache(f, name) {
  return reuseInFlight(async (...args) => {
    const key = `${name}-${JSON.stringify(args)}`;
    if (_shortCache.has(key)) {
      return _shortCache.get(key);
    }
    const value = await f(...args);
    _shortCache.set(key, value);
    return value;
  });
}

// getBalance is called a LOT, so we cache the result
// for 5s and reuseinflight.
export const getBalance = shortCache(async (): Promise<MoneyValue> => {
  return await api("purchases/get-balance");
}, "get-balance");

// Admins can get balance for any specified user -- error if called by non-admin.
// account_id is required.
export async function getBalanceAdmin(account_id: string): Promise<MoneyValue> {
  return await api("purchases/get-balance-admin", { account_id });
}

export async function isPurchaseAllowed(
  service: Service,
  cost?: MoneyValue,
): Promise<{
  allowed: boolean;
  discouraged?: boolean;
  reason?: string;
  chargeAmount?: number;
}> {
  return await api("purchases/is-purchase-allowed", { service, cost });
}

interface PurchasesOptions {
  thisMonth?: boolean; // if true, limit and offset are ignored
  cutoff?: Date; // if given, returns purchases back to this date (limit/offset NOT ignored)
  cutoff_end?: Date;
  limit?: number;
  offset?: number;
  service?: Service;
  project_id?: string;
  group?: boolean;
  day_statement_id?: number;
  month_statement_id?: number;
  no_statement?: boolean;
  tag?: string;
  includeName?: boolean;
}

function parsePurchaseDates(v) {
  for (const x of v.purchases) {
    for (const field of ["time", "period_start", "period_end"]) {
      if (x[field]) {
        x[field] = new Date(x[field]);
      }
    }
  }
  return v;
}

type PurchasesFunction = (
  opts: PurchasesOptions,
) => Promise<{ purchases: Purchase[]; balance: MoneyValue }>;

export const getPurchases: PurchasesFunction = shortCache(
  async (opts: PurchasesOptions) => {
    return parsePurchaseDates(await api("purchases/get-purchases", opts));
  },
  "get-purchases",
);

// Admins can get purchases for any specified user -- error if called by non-admin.
// Same options as getPurchases, but specify the account_id.
export async function getPurchasesAdmin(
  opts: PurchasesOptions & { account_id?: string },
): Promise<{ purchases: Purchase[]; balance: MoneyValue }> {
  return parsePurchaseDates(await api("purchases/get-purchases-admin", opts));
}

export async function getBillingSummaryAdmin(
  account_id: string,
): Promise<AccountBillingSummary> {
  return await api("purchases/get-billing-summary-admin", { account_id });
}

export async function getSubscriptions(opts: {
  limit?: number;
  offset?: number;
}): Promise<Subscription[]> {
  return await api("purchases/get-subscriptions", opts);
}

export async function getSubscription(
  subscription_id: number,
): Promise<Subscription> {
  const x = await api("user-query", {
    query: {
      subscriptions: {
        id: subscription_id,
        created: null,
        cost: null,
        interval: null,
        status: null,
        canceled_at: null,
        resumed_at: null,
        current_period_start: null,
        current_period_end: null,
        latest_purchase_id: null,
        metadata: null,
        payment: null,
      },
    },
  });
  const z = x.query.subscriptions;
  for (const field of [
    "created",
    "canceled_at",
    "resumed_at",
    "current_period_start",
    "current_period_end",
  ]) {
    if (z[field] != null) {
      z[field] = new Date(z[field]);
    }
  }
  const costValue = toDecimal(z.cost ?? 0);
  return {
    ...z,
    cost_per_hour: costValue.div(hoursInInterval(z.interval)).toNumber(),
  };
}

// This is the legacy/manual Stripe renewal-payment path. The React unpaid
// subscription banner does NOT use this; it uses renewSubscription below.
export async function createSubscriptionPayment(subscription_id: number) {
  return await api("purchases/stripe/create-subscription-payment", {
    subscription_id,
  });
}

export interface LiveSubscription {
  id: number;
  cost: MoneyValue;
  status: "unpaid" | "past_due" | "active";
}
export async function getLiveSubscriptions(): Promise<LiveSubscription[]> {
  return await api("purchases/get-live-subscriptions");
}

export async function getStatements(opts: {
  interval: Interval;
  limit?: number;
  offset?: number;
}): Promise<Statement[]> {
  return await api("purchases/get-statements", opts);
}

export async function emailStatement(statement_id: number) {
  return await api("purchases/email-statement", { statement_id });
}

export async function getInvoice(invoice_id: string) {
  return await api("purchases/stripe/get-invoice", { invoice_id });
}

export async function getInvoiceUrl(
  invoice_id: string,
): Promise<string | null> {
  const { url } = await api("purchases/stripe/get-invoice-url", {
    invoice_id,
  });
  return url ?? null;
}

export async function getCostPerDay(opts: { limit?: number; offset?: number }) {
  return (await api("purchases/get-cost-per-day", opts)) as Array<{
    date: string;
    total_cost: MoneyValue;
  }>;
}

// Get all the stripe information about a given user.
export async function getCustomer() {
  return await api("purchases/stripe/get-customer");
}

// Get this month's outstanding charges by service.
export async function getChargesByService(): Promise<{
  [service: string]: MoneyValue;
}> {
  return (await api("purchases/get-charges-by-service")) as {
    [service: string]: MoneyValue;
  };
}

export async function createPaymentIntent(opts: {
  description: string;
  purpose: string;
  lineItems: LineItem[];
  // admins can optionally set a different user account id to charge them
  user_account_id?: string;
  metadata?: { [key: string]: string };
  // a uuid; calls with the same one are the same purchase
  idempotency_key?: string;
}): Promise<PaymentIntentSecret> {
  return await api("purchases/stripe/create-payment-intent", opts);
}

export async function processPaymentIntents(
  opts: {
    checkout_session_id?: string;
    payment_intent_id?: string;
    strict?: boolean;
  } = {},
): Promise<{ count: number }> {
  return await api("purchases/stripe/process-payment-intents", opts);
}

export async function createSetupIntent(opts: {
  description: string;
  billing_details?: {
    name?: string;
    address?: any;
    email?: string;
  };
}): Promise<{ clientSecret: string }> {
  return await api("purchases/stripe/create-setup-intent", opts);
}

export async function getUnpaidInvoices(): Promise<any[]> {
  return await api("purchases/get-unpaid-invoices");
}

// OUTPUT:
//   If service is 'credit', then returns the min allowed credit.
//   service can be an array, in which case returns map from service name to cost.
export const getServiceCost = longCache(async (service: Service) => {
  return await api("purchases/get-service-cost", { service });
}, "get-service-cost");

export const getMinimumPayment = longCache(
  async () => (await getServiceCost("credit")) as number,
  "get-minimum-payment",
);

export interface MembershipChangeQuote {
  change: "new" | "upgrade" | "downgrade";
  target_class: string;
  target_interval: "month" | "year";
  price: MoneyValue;
  charge: MoneyValue;
  refund: MoneyValue;
  existing_subscription_id?: number;
  existing_class?: string;
  existing_promo_grant?: boolean;
  current_period_start?: Date | string;
  current_period_end?: Date | string;
  trial_days?: number;
  trial_available?: boolean;
  trial_requires_billing_details?: boolean;
  trial_requires_payment_method?: boolean;
  trial_email?: string;
  trial_reason?: string;
  allowed?: boolean;
  discouraged?: boolean;
  reason?: string;
  charge_amount?: MoneyValue;
}

export async function getEducatorOffers(): Promise<EducatorOffers> {
  return await (await getPurchasesHubRpc()).getEducatorOffers({});
}

export async function getMembershipChangeQuote(opts: {
  class: string;
  interval: "month" | "year";
  allow_downgrade?: boolean;
}): Promise<MembershipChangeQuote> {
  return await api("purchases/membership-quote", opts);
}

export async function applyMembershipChange(opts: {
  class: string;
  interval: "month" | "year";
  allow_downgrade?: boolean;
}): Promise<
  MembershipChangeQuote & { subscription_id?: number; purchase_id?: number }
> {
  return await api("purchases/membership-change", opts);
}

export async function linkCourseMembershipPackage(opts: {
  package_id: string;
  course_project_id: string;
}): Promise<void> {
  await (await getPurchasesHubRpc()).linkCourseMembershipPackage(opts);
}

export async function getMembershipPackageQuote(opts: {
  package_id?: string;
  kind?: MembershipPackageKind;
  membership_class?: MembershipClass;
  seat_count: number;
  interval?: "month" | "year";
  course_project_id?: string;
  starts_at?: Date | string;
  expires_at?: Date | string;
  metadata?: Record<string, unknown> | null;
}): Promise<MembershipPackageQuote> {
  return await (await getPurchasesHubRpc()).getMembershipPackageQuote(opts);
}

export async function setAutoBalance(
  auto_balance: AutoBalanceConfig,
): Promise<AutoBalanceConfig> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).setAutoBalance({
    auto_balance,
    browser_id: webapp_client.browser_id,
  });
}

export async function purchaseMembershipPackage(opts: {
  package_id?: string;
  kind?: MembershipPackageKind;
  membership_class?: MembershipClass;
  seat_count: number;
  interval?: "month" | "year";
  course_project_id?: string;
  starts_at?: Date | string;
  expires_at?: Date | string;
  metadata?: Record<string, unknown> | null;
}): Promise<{ package_id: string; purchase_id: number }> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).purchaseMembershipPackage({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function purchaseMembershipPackages(opts: {
  products: {
    type: "membership-package";
    package_id?: string;
    kind: MembershipPackageKind;
    membership_class: MembershipClass;
    seat_count: number;
    interval?: "month" | "year";
    course_project_id?: string;
    starts_at?: Date | string;
    expires_at?: Date | string;
    metadata?: Record<string, unknown> | null;
  }[];
}): Promise<{ package_id: string; purchase_id: number }[]> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).purchaseMembershipPackages({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function getTeamLicense(): Promise<TeamLicenseOverview | null> {
  return await (await getPurchasesHubRpc()).getTeamLicense();
}

export async function getTeamLicenseQuote(opts: {
  target_seats: Record<string, number>;
}): Promise<TeamLicenseQuote> {
  return await (await getPurchasesHubRpc()).getTeamLicenseQuote(opts);
}

export async function purchaseTeamLicenseChange(opts: {
  target_seats: Record<string, number>;
}): Promise<TeamLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).purchaseTeamLicenseChange({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function adminProvisionSiteLicense(opts: {
  owner_account_id?: string;
  name: string;
  organization_name: string;
  allowed_domains: string[];
  pools: SiteLicensePoolConfig[];
  custom_terms_url?: string | null;
  custom_policy_url?: string | null;
  terms_version_label?: string | null;
  renewal_policy?: string | null;
  overage_policy?: string | null;
  starts_at?: Date | string | null;
  expires_at?: Date | string | null;
  metadata?: Record<string, unknown> | null;
}): Promise<SiteLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).adminProvisionSiteLicense({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function listSiteLicenseOverviews(
  opts: { admin?: boolean } = {},
): Promise<SiteLicenseOverview[]> {
  return await (await getPurchasesHubRpc()).listSiteLicenseOverviews(opts);
}

export async function updateMembershipPackage(opts: {
  package_id: string;
  owner_account_id?: string;
  site_license_id?: string;
  pool_name?: string;
  seat_count?: number;
  pool_description?: string | null;
  requires_approval?: boolean;
  affiliation_reverification_days?: number | null;
  affiliation_reverification_grace_days?: number | null;
  expires_at?: Date | string | null;
  allowed_domains?: string[];
}): Promise<MembershipPackageDetails> {
  if (!opts.site_license_id) {
    return await (await getPurchasesHubRpc()).updateMembershipPackage(opts);
  }
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).updateMembershipPackage({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function getMembershipPackages(
  opts: {
    user_account_id?: string;
  } = {},
): Promise<MembershipPackageDetails[]> {
  return await (await getPurchasesHubRpc()).getMembershipPackages(opts);
}

export async function assignMembershipPackageSeat(opts: {
  package_id: string;
  target_account_id?: string;
  target_email_address?: string;
  metadata?: Record<string, unknown> | null;
}): Promise<MembershipPackageAssignment> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).assignMembershipPackageSeat({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function revokeMembershipPackageSeat(opts: {
  package_id: string;
  target_account_id?: string;
  target_email_address?: string;
}): Promise<{ revoked: boolean }> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).revokeMembershipPackageSeat({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function assignSiteLicensePoolSeat(opts: {
  package_id: string;
  target_account_id: string;
  grant_expires_at?: Date | string | null;
}): Promise<MembershipPackageAssignment> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).assignSiteLicensePoolSeat({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function searchSiteLicensePoolAccounts(opts: {
  site_license_id: string;
  package_id: string;
  query: string;
  limit?: number;
}): Promise<SiteLicensePoolAccountSearchResult> {
  return await (await getPurchasesHubRpc()).searchSiteLicensePoolAccounts(opts);
}

export async function getClaimableMembershipPackages(opts?: {
  include_claimed_site_license_pools?: boolean;
  site_only?: boolean;
}): Promise<ClaimableMembershipPackage[]> {
  return await (
    await getPurchasesHubRpc()
  ).getClaimableMembershipPackages(opts ?? {});
}

export async function claimMembershipPackageSeat(opts: {
  package_id: string;
  accepted_terms?: boolean;
}): Promise<MembershipPackageAssignment> {
  return await (await getPurchasesHubRpc()).claimMembershipPackageSeat(opts);
}

export async function getSiteLicenseOverview(opts: {
  owner_account_id?: string;
  site_license_id: string;
}): Promise<SiteLicenseOverview> {
  return await (await getPurchasesHubRpc()).getSiteLicenseOverview(opts);
}

export async function updateSiteLicense(opts: {
  site_license_id: string;
  name?: string;
  organization_name?: string;
  allowed_domains?: string[];
  custom_terms_url?: string | null;
  custom_policy_url?: string | null;
  terms_version_label?: string | null;
  renewal_policy?: string | null;
  overage_policy?: string | null;
  starts_at?: Date | string | null;
  expires_at?: Date | string | null;
}): Promise<SiteLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).updateSiteLicense({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function addSiteLicensePool(opts: {
  site_license_id: string;
  pool: SiteLicensePoolConfig;
}): Promise<SiteLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).addSiteLicensePool({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function archiveSiteLicensePool(opts: {
  package_id: string;
}): Promise<SiteLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).archiveSiteLicensePool({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function setSiteLicenseManager(opts: {
  site_license_id: string;
  target_account_id: string;
  role: SiteLicenseManagerRole;
}): Promise<SiteLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).setSiteLicenseManager({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function removeSiteLicenseManager(opts: {
  site_license_id: string;
  target_account_id: string;
}): Promise<SiteLicenseOverview> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).removeSiteLicenseManager({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function requestSiteLicensePool(opts: {
  owner_account_id?: string;
  package_id: string;
  requester_note?: string | null;
  accepted_terms?: boolean;
}): Promise<SiteLicensePoolRequest> {
  return await (await getPurchasesHubRpc()).requestSiteLicensePool(opts);
}

export async function cancelSiteLicensePoolRequest(opts: {
  request_id: string;
}): Promise<SiteLicensePoolRequest> {
  return await (await getPurchasesHubRpc()).cancelSiteLicensePoolRequest(opts);
}

export async function releaseSiteLicensePoolSeat(opts: {
  package_id: string;
}): Promise<{ revoked: boolean }> {
  return await (await getPurchasesHubRpc()).releaseSiteLicensePoolSeat(opts);
}

export async function reviewSiteLicensePoolRequest(opts: {
  owner_account_id?: string;
  request_id: string;
  action: "approve" | "reject";
  review_note?: string | null;
}): Promise<SiteLicensePoolRequest> {
  const { webapp_client } = await import("@cocalc/frontend/webapp-client");
  return await (
    await getPurchasesHubRpc()
  ).reviewSiteLicensePoolRequest({
    ...opts,
    browser_id: webapp_client.browser_id,
  });
}

export async function getSiteLicenseAffiliationReverificationStatus(): Promise<SiteLicenseAffiliationReverificationUserStatus> {
  return await (
    await getPurchasesHubRpc()
  ).getSiteLicenseAffiliationReverificationStatus({});
}

export async function refreshSiteLicenseAffiliationVerification(
  opts: {
    site_license_id?: string;
  } = {},
): Promise<SiteLicenseAffiliationReverificationSeat[]> {
  return await (
    await getPurchasesHubRpc()
  ).refreshSiteLicenseAffiliationVerification(opts);
}

// Deprecated compatibility API; the effective minimum balance is always 0.
export async function getMinBalance(): Promise<MoneyValue> {
  return await api("purchases/get-min-balance");
}

// Deprecated compatibility API; the effective minimum balance is always 0.
export async function adminGetMinBalance(
  _account_id: string,
): Promise<MoneyValue> {
  return 0;
}

// The legacy min_balance credit model is deprecated and no longer editable.
export async function adminSetMinBalance(
  _account_id: string,
  _min_balance: number,
) {
  throw Error("Minimum allowed balance is deprecated and no longer editable.");
}

export async function adminCreateRefund(opts: {
  purchase_id: number;
  reason: Reason;
  notes?: string;
}) {
  return await api("purchases/create-refund", opts);
}

export async function cancelSubscription({
  subscription_id,
  reason,
}: {
  subscription_id: number;
  reason: string;
}) {
  return await api("purchases/cancel-subscription", {
    subscription_id,
    reason,
  });
}

export async function resumeSubscription(subscription_id: number) {
  return await api("purchases/resume-subscription", {
    subscription_id,
  });
}

export async function costToResumeSubscription(
  subscription_id: number,
): Promise<{ periodicCost: MoneyValue; cost: MoneyValue }> {
  return await api("purchases/cost-to-resume-subscription", {
    subscription_id,
  });
}

// User-facing unpaid subscription renewal path. If the backend requires fresh
// auth, the React caller must wrap this in useFreshAuthAction/FreshAuthModal.
export async function renewSubscription(
  subscription_id: number,
): Promise<{ purchase_id: number | null }> {
  return await api("purchases/renew-subscription", {
    subscription_id,
  });
}

// will give error if user is not signed in - they can't make a purchase anyways in that case.
export async function getStripePublishableKey(): Promise<string> {
  const { stripe_publishable_key } = await api(
    "purchases/get-stripe-publishable-key",
  );
  return stripe_publishable_key as string;
}

export async function cancelPaymentIntent(opts: {
  id: string;
  reason: PaymentIntentCancelReason;
}) {
  await api("purchases/stripe/cancel-payment-intent", opts);
}

export async function getPayments(
  opts: {
    // only admins can use this -- if given, gets the open payments for *that* user.
    user_account_id?: string;
    // the rest of the parameters are EXACTLY as for this api endpoint for stripe
    // with all its quirks:   https://docs.stripe.com/api/payment_intents/list
    created?: string | { gt?: number; gte?: number; lt?: number; lte?: number };
    ending_before?: string;
    starting_after?: string;
    limit?: number;
    // load all unfinished payments -- all other options are ignored
    unfinished?: boolean;
    canceled?: boolean;
  } = {},
): Promise<StripeData> {
  return await api("purchases/stripe/get-payments", opts);
}

export async function getOpenPayments(
  opts: {
    // only admins can use this -- if given, gets the open payments for *that* user.
    user_account_id?: string;
  } = {},
): Promise<StripeData> {
  return await api("purchases/stripe/get-open-payments", opts);
}

export async function getCheckoutSession(
  opts: CheckoutSessionOptions,
): Promise<CheckoutSessionSecret> {
  return await api("purchases/stripe/get-checkout-session", opts);
}

export async function getCustomerSession(): Promise<CustomerSessionSecret> {
  return await api("purchases/stripe/get-customer-session");
}

export async function getPaymentMethod(opts: {
  id: string;
  user_account_id?: string;
}) {
  return await api("purchases/stripe/get-payment-method", opts);
}

export async function getPaymentMethods(
  opts: {
    user_account_id?: string;
    ending_before?: string;
    starting_after?: string;
    limit?: number;
  } = {},
): Promise<PaymentMethodData> {
  return await api("purchases/stripe/get-payment-methods", opts);
}

export async function setDefaultPaymentMethod(opts: {
  // id of a payment method
  default_payment_method: string;
}) {
  return await api("purchases/stripe/set-default-payment-method", opts);
}

export async function deletePaymentMethod(opts: {
  // id of a payment method to delete
  payment_method: string;
}) {
  return await api("purchases/stripe/delete-payment-method", opts);
}

export async function getStripeCustomer() {
  return await api("purchases/stripe/get-customer");
}

export async function setStripeCustomer(changes: {
  name?: string;
  address?;
  email?: string;
  // EU or UK VAT number; an empty string removes it.
  vat_id?: string;
}) {
  return await api("purchases/stripe/set-customer", { changes });
}
