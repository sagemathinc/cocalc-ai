import getPool, { PoolClient } from "@cocalc/database/pool";
import type {
  MembershipClass,
  MembershipUsageLimits,
} from "@cocalc/conat/hub/api/purchases";
import { moneyRound2Up, toDecimal } from "@cocalc/util/money";
import {
  applyMembershipTierTemplateFallbacks,
  membershipTierTemplates,
} from "@cocalc/util/membership-tier-templates";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";
import { lastKnownSeedRead } from "@cocalc/server/inter-bay/last-known-seed-read";
import { getMembershipTrialCandidate } from "./trials";
import { assertNoDueMembershipRenewal } from "@cocalc/server/purchases/membership-subscription-guard";

export interface MembershipTierPricing {
  price_monthly?: number;
  price_yearly?: number;
  trial_days?: number;
  course_price?: number;
  course_duration_days?: number;
  course_grace_days?: number;
  course_allowed_domains?: readonly string[] | null;
  instructor_term_price?: number | string | null;
  instructor_term_days?: number | null;
  features?: Record<string, unknown>;
  project_defaults?: Record<string, unknown>;
  ai_limits?: Record<string, unknown>;
  usage_limits?: MembershipUsageLimits;
}

export interface MembershipTierRecord extends MembershipTierPricing {
  id: MembershipClass;
  label?: string;
  store_visible?: boolean;
  store_description?: string;
  store_highlights?: readonly string[];
  site_license_pool_description?: string;
  team_visible?: boolean;
  course_store_visible?: boolean;
  instructor_purchase_visible?: boolean;
  priority?: number;
  disabled?: boolean;
}

export interface MembershipPricingResult {
  price: number;
  charge: number;
  refund: number;
  existing_subscription_id?: number;
  existing_class?: MembershipClass;
  existing_promo_grant?: boolean;
  current_period_start?: Date;
  current_period_end?: Date;
  trial_days?: number;
  trial_available?: boolean;
  trial_email?: string;
  trial_reason?: string;
}

export interface MembershipChangeResult extends MembershipPricingResult {
  change: "new" | "upgrade" | "downgrade";
  target_class: MembershipClass;
  target_interval: "month" | "year";
}

type ActiveMembershipSubscription = {
  id: number;
  metadata: {
    class?: MembershipClass;
    trial?: boolean;
    grant?: boolean;
    source_id?: string;
  };
  cost: number;
  current_period_start: Date;
  current_period_end: Date;
  latest_purchase_cost?: number | string | null;
  latest_purchase_id?: number | null;
  status: string;
};

// The built-in tiers, which stored tiers inherit missing settings from. On a
// CoCalc Star server the free tier has no per-account limits.
function builtInTierTemplates() {
  return membershipTierTemplates(process.env.COCALC_SETUP_PROFILE);
}

export async function getMembershipTiers({
  includeDisabled = true,
  storeVisibleOnly = false,
  courseStoreVisibleOnly = false,
  client,
}: {
  includeDisabled?: boolean;
  storeVisibleOnly?: boolean;
  courseStoreVisibleOnly?: boolean;
  client?: PoolClient;
} = {}): Promise<MembershipTierRecord[]> {
  // Membership tiers are billing/security policy; avoid the generic query cache
  // so admin changes and tests that create tiers are visible immediately.
  const pool = client ?? getPool();
  const { rows } = await pool.query(
    `SELECT id, label, store_visible, store_description, store_highlights,
            site_license_pool_description,
            team_visible, course_store_visible, course_allowed_domains, priority,
            price_monthly, price_yearly, trial_days, course_price, course_duration_days,
            course_grace_days, instructor_purchase_visible,
            instructor_term_price, instructor_term_days,
            project_defaults, ai_limits, features, usage_limits, disabled
     FROM membership_tiers`,
  );
  let tiers = (rows as MembershipTierRecord[]).map(
    (tier) =>
      applyMembershipTierTemplateFallbacks(
        tier,
        builtInTierTemplates(),
      ) as MembershipTierRecord,
  );
  if (!includeDisabled) {
    tiers = tiers.filter((tier) => !tier.disabled);
  }
  if (storeVisibleOnly) {
    tiers = tiers.filter((tier) => tier.store_visible);
  }
  if (courseStoreVisibleOnly) {
    tiers = tiers.filter((tier) => tier.course_store_visible);
  }
  return tiers;
}

export async function getMembershipTierMap({
  includeDisabled = true,
  client,
}: {
  includeDisabled?: boolean;
  client?: PoolClient;
} = {}): Promise<Record<string, MembershipTierRecord>> {
  const tiers = await getMembershipTiers({ includeDisabled, client });
  return membershipTierMapFromTiers(tiers, { includeDisabled });
}

export async function getSeedMembershipTiers({
  includeDisabled = true,
  storeVisibleOnly = false,
  courseStoreVisibleOnly = false,
  client,
  allowStale = false,
}: {
  includeDisabled?: boolean;
  storeVisibleOnly?: boolean;
  courseStoreVisibleOnly?: boolean;
  client?: PoolClient;
  /**
   * Resolving an account's current limits may use recently read tiers while
   * the seed is unreachable (bounded; see lastKnownSeedRead). Purchases,
   * prices and trials must not.
   */
  allowStale?: boolean;
} = {}): Promise<MembershipTierRecord[]> {
  const seedBayId = getConfiguredClusterSeedBayId();
  if (getConfiguredBayId() === seedBayId) {
    return await getMembershipTiers({
      includeDisabled,
      storeVisibleOnly,
      courseStoreVisibleOnly,
      client,
    });
  }
  return await readSeedMembershipTiers(
    JSON.stringify([includeDisabled, storeVisibleOnly, courseStoreVisibleOnly]),
    async (timeout_ms) =>
      (await getInterBayBridge()
        .bayOps(seedBayId, { timeout_ms })
        .getMembershipTiers({
          includeDisabled,
          storeVisibleOnly,
          courseStoreVisibleOnly,
        })) as MembershipTierRecord[],
    { allowStale },
  );
}

// With allowStale, attached bays keep resolving limits with the tiers they
// last read while the seed is unreachable, for a bounded time.
export const readSeedMembershipTiers =
  lastKnownSeedRead<MembershipTierRecord[]>("membership-tiers");

export async function getSeedMembershipTierMap({
  includeDisabled = true,
  client,
  allowStale = false,
}: {
  includeDisabled?: boolean;
  client?: PoolClient;
  allowStale?: boolean;
} = {}): Promise<Record<string, MembershipTierRecord>> {
  const tiers = await getSeedMembershipTiers({
    includeDisabled,
    client,
    allowStale,
  });
  return membershipTierMapFromTiers(tiers, { includeDisabled });
}

export async function getSeedMembershipTierById({
  id,
  includeDisabled = true,
  client,
  allowStale = false,
}: {
  id: MembershipClass;
  includeDisabled?: boolean;
  client?: PoolClient;
  allowStale?: boolean;
}): Promise<MembershipTierRecord | undefined> {
  return (
    await getSeedMembershipTierMap({ includeDisabled, client, allowStale })
  )[id];
}

export function membershipTierMapFromTiers(
  tiers: readonly MembershipTierRecord[],
  {
    includeDisabled = true,
  }: {
    includeDisabled?: boolean;
  } = {},
): Record<string, MembershipTierRecord> {
  const builtInTiers = Object.values(builtInTierTemplates()).filter(
    (tier) => includeDisabled || !(tier as MembershipTierRecord).disabled,
  ) as MembershipTierRecord[];
  const configuredTiers = includeDisabled
    ? tiers
    : tiers.filter((tier) => !tier.disabled);
  return [...builtInTiers, ...configuredTiers].reduce(
    (acc, tier) => {
      acc[tier.id] = tier;
      return acc;
    },
    {} as Record<string, MembershipTierRecord>,
  );
}

export async function getMembershipTierById({
  id,
  client,
}: {
  id: MembershipClass;
  client?: PoolClient;
}): Promise<MembershipTierRecord | undefined> {
  const pool = client ?? getPool();
  const { rows } = await pool.query(
    `SELECT id, label, store_visible, store_description, store_highlights,
            site_license_pool_description,
            team_visible, course_store_visible, course_allowed_domains, priority,
            price_monthly, price_yearly, trial_days, course_price, course_duration_days,
            course_grace_days, instructor_purchase_visible,
            instructor_term_price, instructor_term_days,
            project_defaults, ai_limits, features, usage_limits, disabled
     FROM membership_tiers
     WHERE id=$1`,
    [id],
  );
  const tier = rows[0] as MembershipTierRecord | undefined;
  if (tier == null) {
    return builtInTierTemplates()[id] as MembershipTierRecord | undefined;
  }
  return applyMembershipTierTemplateFallbacks(
    tier,
    builtInTierTemplates(),
  ) as MembershipTierRecord;
}

export function getMembershipPrice(
  tier: MembershipTierRecord | undefined,
  interval: "month" | "year",
): number {
  if (!tier) {
    throw Error("membership tier not configured");
  }
  const price = interval == "month" ? tier.price_monthly : tier.price_yearly;
  const priceValue = toDecimal(price ?? 0);
  if (
    price == null ||
    !Number.isFinite(priceValue.toNumber()) ||
    priceValue.lt(0)
  ) {
    throw Error(`invalid membership price for "${tier.id}" (${interval})`);
  }
  return priceValue.toNumber();
}

export async function getActiveMembershipSubscription({
  account_id,
  client,
  tierMap,
}: {
  account_id: string;
  client?: PoolClient;
  tierMap?: Record<string, MembershipTierRecord>;
}): Promise<ActiveMembershipSubscription | undefined> {
  const pool = client ?? getPool();
  const { rows } = await pool.query(
    `SELECT s.id, s.metadata, s.cost, s.current_period_start,
            s.current_period_end, s.latest_purchase_id, s.status,
            p.cost AS latest_purchase_cost
       FROM subscriptions s
       LEFT JOIN purchases p
         ON p.id=s.latest_purchase_id
        AND p.account_id=s.account_id
        AND p.service='membership'
       LEFT JOIN LATERAL (
         SELECT state, not_before
           FROM subscription_renewal_attempts
          WHERE subscription_id=s.id
            AND state IN ('scheduled','processing')
          ORDER BY period_end DESC
          LIMIT 1
       ) a ON TRUE
       WHERE s.account_id=$1
         AND s.metadata->>'type'='membership'
         AND s.status IN ('active','canceled')
         AND (
           s.current_period_end >= NOW() OR
           (s.status='active' AND a.not_before <= NOW())
         )
       ORDER BY s.current_period_end DESC, s.id DESC`,
    [account_id],
  );
  const subscriptions = rows as ActiveMembershipSubscription[];
  if (subscriptions.length == 0) {
    return undefined;
  }
  const tiers =
    tierMap ?? (await getMembershipTierMap({ includeDisabled: true, client }));
  return subscriptions.reduce((best, subscription) =>
    compareEffectiveMembershipSubscriptions(subscription, best, tiers) > 0
      ? subscription
      : best,
  );
}

function compareEffectiveMembershipSubscriptions(
  left: ActiveMembershipSubscription,
  right: ActiveMembershipSubscription,
  tierMap: Record<string, MembershipTierRecord>,
): number {
  const leftPriority = subscriptionTierPriority(left, tierMap);
  const rightPriority = subscriptionTierPriority(right, tierMap);
  if (leftPriority != rightPriority) {
    return leftPriority - rightPriority;
  }
  const leftStatus = subscriptionStatusRank(left.status);
  const rightStatus = subscriptionStatusRank(right.status);
  if (leftStatus != rightStatus) {
    return leftStatus - rightStatus;
  }
  const leftEnd = new Date(left.current_period_end).valueOf();
  const rightEnd = new Date(right.current_period_end).valueOf();
  if (leftEnd != rightEnd) {
    return leftEnd - rightEnd;
  }
  return left.id - right.id;
}

function subscriptionTierPriority(
  subscription: ActiveMembershipSubscription,
  tierMap: Record<string, MembershipTierRecord>,
): number {
  const membershipClass = subscription.metadata?.class ?? "free";
  return tierMap[membershipClass]?.priority ?? 0;
}

function subscriptionStatusRank(status: string): number {
  switch (status) {
    case "active":
      return 4;
    case "canceled":
      return 1;
    default:
      return 0;
  }
}

function subscriptionRefundBasis(subscription: ActiveMembershipSubscription) {
  if (isFreePromoSubscription(subscription)) {
    return toDecimal(0);
  }
  const basis =
    subscription.latest_purchase_cost != null
      ? subscription.latest_purchase_cost
      : (subscription.cost ?? 0);
  const amount = toDecimal(basis);
  return amount.lt(0) ? toDecimal(0) : amount;
}

function isFreePromoSubscription(subscription?: ActiveMembershipSubscription) {
  return (
    subscription != null &&
    subscription.latest_purchase_id == null &&
    (subscription.metadata?.trial === true ||
      subscription.metadata?.grant === true)
  );
}

function isLegacyMigrationMembershipGrant(
  subscription?: ActiveMembershipSubscription,
) {
  return (
    isFreePromoSubscription(subscription) &&
    subscription?.metadata?.source_id === "legacy-migration"
  );
}

function proratedSubscriptionRefund(
  subscription: ActiveMembershipSubscription,
) {
  const start = new Date(subscription.current_period_start).valueOf();
  const end = new Date(subscription.current_period_end).valueOf();
  const now = Date.now();
  if (end <= now || end <= start) {
    return toDecimal(0);
  }
  const fraction = Math.max(0, Math.min(1, (end - now) / (end - start)));
  return moneyRound2Up(subscriptionRefundBasis(subscription).mul(fraction));
}

// The account already has this membership or a better one, so trying again later
// is no use: it only works if that membership ends, and then the person may not
// want it anymore.
export class MembershipChangeRefusedError extends Error {
  code = "membership_change_refused";
}

export async function computeMembershipPricing({
  account_id,
  targetClass,
  interval,
  client,
  tierMap,
}: {
  account_id: string;
  targetClass: MembershipClass;
  interval: "month" | "year";
  client?: PoolClient;
  tierMap?: Record<string, MembershipTierRecord>;
}): Promise<MembershipPricingResult> {
  await assertNoDueMembershipRenewal({
    account_id,
    client: client ?? getPool(),
  });
  const tiers =
    tierMap ??
    (await getMembershipTierMap({
      includeDisabled: true,
      client,
    }));
  let targetTier: MembershipTierRecord | undefined = tiers[targetClass];
  if (!targetTier && tierMap == null) {
    targetTier = await getMembershipTierById({
      id: targetClass,
      client,
    });
  }
  if (!targetTier || targetTier.disabled) {
    throw Error(`membership tier "${targetClass}" is not available`);
  }
  const price = getMembershipPrice(targetTier, interval);
  const priceValue = toDecimal(price);
  const existing = await getActiveMembershipSubscription({
    account_id,
    client,
    tierMap: tiers,
  });

  const existingClass = existing?.metadata?.class;
  const existingTier = existingClass ? tiers[existingClass] : undefined;
  const existingPriority = existingTier?.priority ?? 0;
  const targetPriority = targetTier?.priority ?? 0;
  if (existingClass) {
    if (existingClass == targetClass) {
      throw new MembershipChangeRefusedError(
        `already subscribed to ${targetClass}`,
      );
    }
    if (targetPriority <= existingPriority) {
      throw new MembershipChangeRefusedError("unsupported membership change");
    }
  }

  let refund = toDecimal(0);
  if (existingClass && targetPriority > existingPriority) {
    refund = proratedSubscriptionRefund(existing);
  }

  const charge = moneyRound2Up(
    priceValue.sub(refund).lt(0) ? 0 : priceValue.sub(refund),
  );
  const trial =
    existing == null
      ? await getMembershipTrialCandidate({
          account_id,
          trial_days: targetTier.trial_days ?? 0,
          client,
        })
      : { trial_days: 0, trial_available: false };
  return {
    price: priceValue.toNumber(),
    charge: trial.trial_available ? 0 : charge.toNumber(),
    refund: refund.toNumber(),
    existing_subscription_id: existing?.id,
    existing_class: existing?.metadata?.class,
    current_period_start: existing?.current_period_start,
    current_period_end: existing?.current_period_end,
    ...trial,
  };
}

export async function computeMembershipChange({
  account_id,
  targetClass,
  interval,
  allowDowngrade = false,
  storeVisibleOnly = false,
  client,
  tierMap,
}: {
  account_id: string;
  targetClass: MembershipClass;
  interval: "month" | "year";
  allowDowngrade?: boolean;
  storeVisibleOnly?: boolean;
  client?: PoolClient;
  tierMap?: Record<string, MembershipTierRecord>;
}): Promise<MembershipChangeResult> {
  await assertNoDueMembershipRenewal({
    account_id,
    client: client ?? getPool(),
  });
  const tiers =
    tierMap ??
    (await getMembershipTierMap({
      includeDisabled: true,
      client,
    }));
  const targetTier = tiers[targetClass];
  if (!targetTier || targetTier.disabled) {
    throw Error(`membership tier "${targetClass}" is not available`);
  }
  if (storeVisibleOnly && !targetTier.store_visible) {
    // Educational offers: tiers marked "available for instructor purchase"
    // can be bought by eligible educators even though they are not listed in
    // the public store.
    if (!targetTier.instructor_purchase_visible) {
      throw Error(`membership tier "${targetClass}" is not available`);
    }
    const { assertEducatorEligible } = await import("./educator/eligibility");
    await assertEducatorEligible({ account_id, client });
  }

  const price = getMembershipPrice(targetTier, interval);
  const priceValue = toDecimal(price);
  const existing = await getActiveMembershipSubscription({
    account_id,
    client,
    tierMap: tiers,
  });
  const existingClass = existing?.metadata?.class;
  const replacingLegacyMigrationGrant =
    isLegacyMigrationMembershipGrant(existing);
  if (
    existingClass &&
    existingClass == targetClass &&
    !replacingLegacyMigrationGrant
  ) {
    throw new MembershipChangeRefusedError(
      `already subscribed to ${targetClass}`,
    );
  }

  const existingTier = existingClass ? tiers[existingClass] : undefined;
  const existingPriority = existingTier?.priority ?? 0;
  const targetPriority = targetTier?.priority ?? 0;

  let change: MembershipChangeResult["change"] = "new";
  if (replacingLegacyMigrationGrant && existingClass === targetClass) {
    change = "upgrade";
  } else if (existingClass) {
    if (targetPriority > existingPriority) {
      change = "upgrade";
    } else {
      change = "downgrade";
    }
  }
  if (change == "downgrade" && !allowDowngrade) {
    throw new MembershipChangeRefusedError("unsupported membership change");
  }

  let refund = toDecimal(0);
  if (change == "upgrade" && existing && !replacingLegacyMigrationGrant) {
    refund = proratedSubscriptionRefund(existing);
  }
  const charge = replacingLegacyMigrationGrant
    ? toDecimal(0)
    : change == "downgrade"
      ? toDecimal(0)
      : moneyRound2Up(
          priceValue.sub(refund).lt(0) ? 0 : priceValue.sub(refund),
        );
  const trial =
    change == "new"
      ? await getMembershipTrialCandidate({
          account_id,
          trial_days: targetTier.trial_days ?? 0,
          client,
        })
      : { trial_days: 0, trial_available: false };

  return {
    change,
    target_class: targetClass,
    target_interval: interval,
    price: priceValue.toNumber(),
    charge: trial.trial_available ? 0 : charge.toNumber(),
    refund: refund.toNumber(),
    existing_subscription_id: existing?.id,
    existing_class: existingClass,
    existing_promo_grant: replacingLegacyMigrationGrant,
    current_period_start: existing?.current_period_start,
    current_period_end: existing?.current_period_end,
    ...trial,
  };
}
