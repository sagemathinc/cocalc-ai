/*
 *  This file is part of CoCalc: Copyright © 2025 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  Alert,
  Button,
  Collapse,
  Flex,
  Modal,
  Space,
  Spin,
  Typography,
} from "antd";
import { delay } from "awaiting";
import dayjs from "dayjs";
import { useEffect, useMemo, useState } from "react";

import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import api from "@cocalc/frontend/client/api";
import { Icon } from "@cocalc/frontend/components";
import StripePayment, {
  BillingSetupModal,
} from "@cocalc/frontend/purchases/stripe-payment";
import {
  useEmailVerificationRequired,
  VerifyEmailRequiredPanel,
} from "@cocalc/frontend/app/verify-email-banner";
import {
  applyMembershipChange,
  getMembershipChangeQuote,
  type MembershipChangeQuote,
} from "@cocalc/frontend/purchases/api";
import {
  filterMembershipTiersForBillingInterval,
  isFreeMembershipTier,
  MembershipBillingSelector,
  MembershipPricingTierGrid,
  MembershipPricingTierTile,
  membershipPriceValue,
  type BillingInterval,
  type MembershipPricingTier,
} from "./membership-pricing-chooser";
import { MembershipTierComparison } from "./membership-tier-details";
import { useIncludedAiEnabled } from "@cocalc/frontend/misc/use-included-ai";
import { MEMBERSHIP_CHANGE } from "@cocalc/util/db-schema/purchases";
import { sortMembershipTiersByDisplayOrder } from "@cocalc/util/membership-tier-order";
import { currency } from "@cocalc/util/misc";
import { moneyRound2Up, toDecimal, type MoneyValue } from "@cocalc/util/money";
import { formatMembershipCreditPurchaseDescription } from "@cocalc/util/purchases/descriptions";
import type { LineItem } from "@cocalc/util/stripe/types";
import type {
  MembershipDetails,
  MembershipResolution,
} from "@cocalc/conat/hub/api/purchases";
import { appBasePath } from "@cocalc/frontend/customize/app-base-path";
import { joinUrlPath } from "@cocalc/util/url-path";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { useTypedRedux } from "@cocalc/frontend/app-framework";

const { Text } = Typography;
const MEMBERSHIP_FINALIZATION_TIMEOUT_MS = 30_000;
const MEMBERSHIP_FINALIZATION_POLL_MS = 1_000;

interface MembershipTier extends MembershipPricingTier {
  instructor_purchase_visible?: boolean;
  id: string;
  label?: string;
  store_visible?: boolean;
  priority?: number;
  price_monthly?: MoneyValue;
  price_yearly?: MoneyValue;
  trial_days?: number;
  disabled?: boolean;
}

interface MembershipTiersResponse {
  tiers?: MembershipTier[];
}

interface MembershipSnapshot {
  details?: MembershipDetails | null;
  membership: MembershipResolution;
}

function billingDescription(interval: BillingInterval): string {
  return interval === "year" ? "billed annually" : "billed monthly";
}

function formatCompactCurrency(value: unknown): string {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return currency(0, 0);
  const rounded = Math.round(numberValue);
  return Math.abs(numberValue - rounded) < 0.005
    ? currency(rounded, 0)
    : currency(numberValue);
}

function formatLongDate(value?: Date | string): string | undefined {
  if (value == null) return;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return;
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

function projectedPeriodEnd({
  interval,
  quote,
}: {
  interval: BillingInterval;
  quote: MembershipChangeQuote;
}): Date {
  if (quote.trial_available && quote.trial_days) {
    return dayjs().add(quote.trial_days, "day").toDate();
  }
  const currentPeriodEnd = quote.current_period_end
    ? dayjs(quote.current_period_end)
    : null;
  if (
    quote.existing_promo_grant === true &&
    currentPeriodEnd?.isAfter(dayjs())
  ) {
    return currentPeriodEnd.toDate();
  }
  return dayjs()
    .add(1, interval === "year" ? "year" : "month")
    .toDate();
}

function monthlyRate({
  interval,
  tier,
}: {
  interval: BillingInterval;
  tier: MembershipTier;
}): string | undefined {
  const price =
    interval === "year"
      ? membershipPriceValue(tier.price_yearly)
      : membershipPriceValue(tier.price_monthly);
  if (price == null || price <= 0) return;
  const monthly = interval === "year" ? price / 12 : price;
  return `${formatCompactCurrency(monthly)}/month`;
}

interface Props {
  currentClassOverride?: string;
  currentIntervalOverride?: BillingInterval;
  initialTargetClass?: string;
  initialTargetInterval?: BillingInterval;
  replaceCurrentCanceledSubscription?: boolean;
  open: boolean;
  onClose: () => void;
  onChanged?: () => void;
}

export default function MembershipPurchaseModal(props: Props) {
  const emailVerificationRequired = useEmailVerificationRequired();
  if (emailVerificationRequired) {
    return (
      <Modal
        footer={null}
        open={props.open}
        onCancel={props.onClose}
        onOk={props.onClose}
        width={620}
        title="Change Membership"
      >
        <VerifyEmailRequiredPanel
          compact
          title="Verify your email before upgrading membership"
          description="Please verify your email address before upgrading or changing your membership."
        />
      </Modal>
    );
  }
  return <MembershipPurchaseModalInner {...props} />;
}

function MembershipPurchaseModalInner({
  currentClassOverride,
  currentIntervalOverride,
  initialTargetClass,
  initialTargetInterval,
  replaceCurrentCanceledSubscription,
  open,
  onClose,
  onChanged,
}: Props) {
  const [membership, setMembership] = useState<MembershipResolution | null>(
    null,
  );
  const [tiers, setTiers] = useState<MembershipTier[]>([]);
  const [interval, setInterval] = useState<BillingInterval>("year");
  const [loading, setLoading] = useState<boolean>(false);
  const [initialLoadComplete, setInitialLoadComplete] =
    useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [renewalInProgress, setRenewalInProgress] = useState<boolean>(false);
  const [selectedTierId, setSelectedTierId] = useState<string | null>(null);
  const [quote, setQuote] = useState<MembershipChangeQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false);
  const [quoteError, setQuoteError] = useState<string>("");
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [paymentSubmitting, setPaymentSubmitting] = useState<boolean>(false);
  const [billingSetupOpen, setBillingSetupOpen] = useState<boolean>(false);
  const [quoteRefreshKey, setQuoteRefreshKey] = useState<number>(0);
  const [place, setPlace] = useState<
    "choose" | "checkout" | "processing" | "done"
  >("choose");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const stripeEnabled = !!useTypedRedux("customize", "stripe_enabled");
  const includedAi = useIncludedAiEnabled();

  const load = async ({ showLoading = true } = {}) => {
    if (showLoading) {
      setLoading(true);
    }
    setError("");
    try {
      const [membershipResult, tiersResult, detailsResult] = await Promise.all([
        api("purchases/get-membership"),
        api("purchases/get-membership-tiers"),
        webapp_client.conat_client.hub.purchases.getMembershipDetails(),
      ]);
      setMembership(membershipResult as MembershipResolution);
      setTiers((tiersResult as MembershipTiersResponse)?.tiers ?? []);
      setRenewalInProgress(
        ((detailsResult as MembershipDetails)?.candidates ?? []).some(
          (candidate) =>
            candidate.source === "subscription" &&
            candidate.subscription_renewal_state != null,
        ),
      );
      return membershipResult as MembershipResolution;
    } catch (err) {
      setError(`${err}`);
    } finally {
      if (showLoading) {
        setLoading(false);
        setInitialLoadComplete(true);
      }
    }
  };

  const refreshMembershipSnapshot = async (): Promise<MembershipSnapshot> => {
    const [membershipResult, detailsResult] = await Promise.all([
      api("purchases/get-membership"),
      webapp_client.conat_client.hub.purchases.getMembershipDetails(),
    ]);
    const nextMembership = membershipResult as MembershipResolution;
    setMembership(nextMembership);
    return {
      details: (detailsResult as MembershipDetails) ?? null,
      membership: nextMembership,
    };
  };

  useEffect(() => {
    if (!open) {
      setInitialLoadComplete(false);
      return;
    }
    setInitialLoadComplete(false);
    setSelectedTierId(initialTargetClass ?? null);
    setQuote(null);
    setQuoteError("");
    setInterval(initialTargetInterval ?? "year");
    setBillingSetupOpen(false);
    setQuoteRefreshKey(0);
    setPaymentSubmitting(false);
    setRenewalInProgress(false);
    setPlace(initialTargetClass ? "checkout" : "choose");
    load();
  }, [open, initialTargetClass, initialTargetInterval]);

  const availableTiers = useMemo(() => {
    return sortMembershipTiersByDisplayOrder(
      tiers.filter(
        (tier) =>
          !tier.disabled &&
          (tier.store_visible ||
            // Educational offer opened explicitly from the educator card;
            // the server checks eligibility when quoting.
            (tier.instructor_purchase_visible === true &&
              tier.id === initialTargetClass)),
      ),
    );
  }, [tiers, initialTargetClass]);
  const visibleTiers = useMemo(
    () => filterMembershipTiersForBillingInterval(availableTiers, interval),
    [availableTiers, interval],
  );

  const tierById = useMemo(() => {
    return availableTiers.reduce(
      (acc, tier) => {
        acc[tier.id] = tier;
        return acc;
      },
      {} as Record<string, MembershipTier>,
    );
  }, [availableTiers]);

  useEffect(() => {
    if (
      !open ||
      !initialLoadComplete ||
      renewalInProgress ||
      error ||
      !selectedTierId ||
      place !== "checkout"
    ) {
      return;
    }
    const loadQuote = async () => {
      setQuote(null);
      setQuoteError("");
      setQuoteLoading(true);
      try {
        const result = await getMembershipChangeQuote({
          class: selectedTierId,
          interval,
          allow_downgrade: true,
        });
        setQuote(result);
      } catch (err) {
        setQuoteError(`${err}`);
      } finally {
        setQuoteLoading(false);
      }
    };
    loadQuote();
  }, [
    error,
    initialLoadComplete,
    interval,
    open,
    place,
    quoteRefreshKey,
    renewalInProgress,
    selectedTierId,
  ]);

  const currentPersonalClass =
    currentClassOverride ??
    (membership?.source === "subscription" || membership?.source === "free"
      ? membership.source === "subscription" &&
        membership.subscription_status === "canceled" &&
        replaceCurrentCanceledSubscription
        ? undefined
        : membership.class
      : undefined);
  const currentPersonalInterval =
    currentIntervalOverride ??
    (membership?.source === "subscription"
      ? membership.subscription_interval
      : undefined);
  const selectedTier = selectedTierId ? tierById[selectedTierId] : undefined;
  const selectedLabel = selectedTier?.label ?? selectedTier?.id ?? "";

  const quoteChargeValue = toDecimal(quote?.charge ?? 0);
  const quotePriceValue = toDecimal(quote?.price ?? 0);
  const rawChargeAmount =
    quote?.charge_amount ??
    (quote as { chargeAmount?: number } | null)?.chargeAmount;
  const chargeAmountValue =
    rawChargeAmount != null ? toDecimal(rawChargeAmount) : quoteChargeValue;
  const paymentRequired =
    quote?.allowed === false &&
    rawChargeAmount != null &&
    chargeAmountValue.gt(0);
  const refundValue = toDecimal(quote?.refund ?? 0);

  const lineItems: LineItem[] = [];
  if (quote && selectedTier && chargeAmountValue.gt(0)) {
    const targetLineDescription = formatMembershipCreditPurchaseDescription({
      interval,
      membershipLabel: selectedLabel,
    });
    lineItems.push({
      description: targetLineDescription,
      amount: moneyRound2Up(
        refundValue.gt(0) ? quotePriceValue : quoteChargeValue,
      ).toNumber(),
    });
    if (refundValue.gt(0)) {
      const existingLabel = quote.existing_class
        ? (tierById[quote.existing_class]?.label ?? quote.existing_class)
        : "current";
      lineItems.push({
        description: `Prorated credit for current ${existingLabel} membership`,
        amount: moneyRound2Up(refundValue.neg()).toNumber(),
      });
    }
    const lineItemTotal = lineItems.reduce(
      (total, lineItem) => total.add(toDecimal(lineItem.amount)),
      toDecimal(0),
    );
    if (chargeAmountValue.lt(lineItemTotal)) {
      lineItems.push({
        description: "Account credit applied",
        amount: chargeAmountValue.sub(lineItemTotal).toNumber(),
      });
    } else if (chargeAmountValue.gt(lineItemTotal)) {
      lineItems.push({
        description: "Additional account credit",
        amount: chargeAmountValue.sub(lineItemTotal).toNumber(),
      });
    }
  }

  const canProceed = quote?.allowed !== false || paymentRequired;
  const showFullPaymentSummary = lineItems.length > 1;
  const targetMonthlyRate = selectedTier
    ? monthlyRate({ interval, tier: selectedTier })
    : undefined;
  const targetSummary =
    selectedTier == null
      ? ""
      : targetMonthlyRate == null
        ? `${selectedLabel} membership`
        : `${selectedLabel}: ${targetMonthlyRate}, ${billingDescription(
            interval,
          )}${
            quote?.existing_promo_grant === true
              ? ", first paid renewal after your current free grant"
              : quote?.change === "downgrade"
                ? ""
                : quote?.trial_available && quote?.trial_days
                  ? `, ${Math.floor(quote.trial_days)}-day free trial`
                  : ", starts today"
          }`;
  const targetSummaryText = targetSummary ? `${targetSummary}.` : "";
  const currentPeriodEndText = formatLongDate(quote?.current_period_end);
  const upcomingRenewalText =
    quote && quote.change !== "downgrade" && quotePriceValue.gt(0)
      ? formatLongDate(projectedPeriodEnd({ interval, quote }))
      : undefined;
  const upcomingRenewalLabel =
    quote?.existing_promo_grant === true
      ? "First paid renewal"
      : "Upcoming renewal";
  const confirmChangeLabel =
    quote?.change === "downgrade" ? "Confirm downgrade" : "Confirm change";
  const trialRequiresBillingDetails =
    quote?.allowed === false && !!quote.trial_requires_billing_details;
  const trialRequiresPaymentMethod =
    quote?.allowed === false && !!quote.trial_requires_payment_method;
  const trialSetupRequired =
    trialRequiresBillingDetails || trialRequiresPaymentMethod;
  const trialSetupButtonLabel =
    trialRequiresBillingDetails && trialRequiresPaymentMethod
      ? "Add billing details and payment method to start free trial"
      : trialRequiresBillingDetails
        ? "Add billing details to start free trial"
        : "Add payment method to start free trial";

  function isCurrentChoice(tier: MembershipTier): boolean {
    if (tier.id !== currentPersonalClass) return false;
    if (isFreeMembershipTier(tier)) return true;
    return (
      currentPersonalInterval == null || currentPersonalInterval === interval
    );
  }

  function selectTier(tier: MembershipTier) {
    if (isCurrentChoice(tier)) return;
    setSelectedTierId(tier.id);
    setQuote(null);
    setQuoteError("");
    setPaymentSubmitting(false);
    setPlace("checkout");
  }

  function backToChooser() {
    setSelectedTierId(null);
    setQuote(null);
    setQuoteError("");
    setPaymentSubmitting(false);
    setPlace("choose");
  }

  function snapshotHasSelectedPersonalMembership({
    details,
    membership,
  }: MembershipSnapshot): boolean {
    if (selectedTierId == null) return false;
    if (
      membership.source === "subscription" &&
      membership.class === selectedTierId &&
      (membership.subscription_interval == null ||
        membership.subscription_interval === interval)
    ) {
      return true;
    }
    return (
      details?.candidates.some(
        (candidate) =>
          candidate.source === "subscription" &&
          candidate.class === selectedTierId &&
          candidate.subscription_status !== "canceled" &&
          (candidate.subscription_interval == null ||
            candidate.subscription_interval === interval),
      ) ?? false
    );
  }

  async function waitForSelectedPersonalMembership(): Promise<boolean> {
    const deadline = Date.now() + MEMBERSHIP_FINALIZATION_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      const snapshot = await refreshMembershipSnapshot();
      onChanged?.();
      if (snapshotHasSelectedPersonalMembership(snapshot)) {
        return true;
      }
      await delay(MEMBERSHIP_FINALIZATION_POLL_MS);
    }
    return false;
  }

  const directChange = async () => {
    if (!selectedTierId) return;
    setActionLoading(true);
    setQuoteError("");
    try {
      const completed = await runFreshAuthAction(async () => {
        await applyMembershipChange({
          class: selectedTierId,
          interval,
          allow_downgrade: true,
        });
        setPlace("done");
        await load();
        onChanged?.();
      });
      if (!completed) {
        return;
      }
    } catch (err) {
      setQuoteError(`${err}`);
    } finally {
      setActionLoading(false);
    }
  };

  const finalizePaidChange = async () => {
    setActionLoading(true);
    setQuoteError("");
    setPlace("processing");
    try {
      await load({ showLoading: false });
      onChanged?.();
      if (await waitForSelectedPersonalMembership()) {
        setPlace("done");
        return;
      }
      setQuoteError(
        "Payment was submitted, but CoCalc could not confirm the membership update. Please check again shortly or contact support if the membership does not update.",
      );
    } catch (err) {
      await load({ showLoading: false });
      onChanged?.();
      setQuoteError(`${err}`);
    } finally {
      setActionLoading(false);
    }
  };

  const modalWidth = place === "choose" ? 1180 : 600;

  function renderChooseStep() {
    return (
      <Space vertical size="large" style={{ width: "100%" }}>
        <MembershipBillingSelector
          billingInterval={interval}
          setBillingInterval={setInterval}
        />
        {visibleTiers.length === 0 ? (
          <Alert
            showIcon
            type="info"
            title={`No ${interval === "month" ? "monthly" : "annual"} membership tiers are currently available.`}
          />
        ) : (
          <>
            <MembershipPricingTierGrid>
              {visibleTiers.map((tier) => {
                const current = isCurrentChoice(tier);
                return (
                  <MembershipPricingTierTile
                    billingInterval={interval}
                    current={current}
                    key={tier.id}
                    onClick={current ? undefined : () => selectTier(tier)}
                    tier={tier}
                  />
                );
              })}
            </MembershipPricingTierGrid>
            <Collapse
              items={[
                {
                  children: (
                    <MembershipTierComparison
                      currentTierId={currentPersonalClass}
                      includedAi={includedAi}
                      showTitle={false}
                      tiers={visibleTiers}
                    />
                  ),
                  key: "exact-membership-details",
                  label: "Compare exact limits and features",
                },
              ]}
            />
          </>
        )}
        <Flex justify="center">
          <Button
            href={joinUrlPath(appBasePath, "pricing")}
            rel="noreferrer"
            target="_blank"
          >
            Open public pricing page <Icon name="external-link" />
          </Button>
        </Flex>
      </Space>
    );
  }

  function renderCheckoutStep() {
    if (!quote || !selectedTierId) return null;
    return (
      <Space align="center" vertical style={{ width: "100%" }}>
        <Alert
          type="info"
          showIcon={false}
          style={{ width: "100%" }}
          title={
            <Space align="center" vertical>
              {targetSummaryText ? (
                <Text strong style={{ fontSize: 16 }}>
                  {targetSummaryText}
                </Text>
              ) : null}
              {quote.change === "downgrade" ? (
                <>
                  {currentPeriodEndText ? (
                    <Text>
                      Your current membership remains active until{" "}
                      {currentPeriodEndText}. {selectedLabel} starts after that
                      date.
                    </Text>
                  ) : null}
                  <Text>No payment is due now.</Text>
                </>
              ) : upcomingRenewalText ? (
                <Text>
                  {upcomingRenewalLabel}: {formatCompactCurrency(quote.price)}{" "}
                  on {upcomingRenewalText}, unless canceled.
                </Text>
              ) : null}
            </Space>
          }
        />
        {paymentSubmitting && (
          <Alert
            showIcon
            type="info"
            title="Processing payment"
            description="Creating the invoice and charging your saved payment method. This can take a few seconds."
          />
        )}
        <Button
          disabled={paymentSubmitting || actionLoading}
          onClick={backToChooser}
        >
          Change selection
        </Button>
        {trialSetupRequired && !stripeEnabled && (
          <Alert
            showIcon
            type="warning"
            title="Card billing is not configured on this site."
            description="This membership can only be activated if account credit covers the full charge. Contact an administrator to add account credit or enable Stripe billing."
          />
        )}
        {trialSetupRequired && stripeEnabled && (
          <Button
            disabled={paymentSubmitting || actionLoading}
            onClick={() => setBillingSetupOpen(true)}
            type="primary"
          >
            {trialSetupButtonLabel}
          </Button>
        )}
        {canProceed && quoteChargeValue.gt(0) && chargeAmountValue.gt(0) && (
          <StripePayment
            disabled={actionLoading}
            lineItems={lineItems}
            description={formatMembershipCreditPurchaseDescription({
              interval,
              membershipLabel: selectedLabel,
            })}
            purpose={MEMBERSHIP_CHANGE}
            summaryMode={showFullPaymentSummary ? "full" : "total-only"}
            title={null}
            metadata={{
              membership_class: selectedTierId,
              membership_interval: interval,
              allow_downgrade: "true",
            }}
            onSubmittingChange={setPaymentSubmitting}
            onFinished={async (total) => {
              if (!total) {
                await directChange();
              } else {
                await finalizePaidChange();
              }
            }}
          />
        )}
        {canProceed && (quoteChargeValue.eq(0) || chargeAmountValue.eq(0)) && (
          <Space>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="primary"
              loading={actionLoading}
              onClick={directChange}
            >
              {confirmChangeLabel}
            </Button>
          </Space>
        )}
      </Space>
    );
  }

  function renderProcessingStep() {
    if (quoteError) {
      return (
        <Space align="center" vertical size="middle" style={{ width: "100%" }}>
          <Alert
            showIcon
            type="error"
            title="Membership update not confirmed"
            description={quoteError}
          />
          <Button type="primary" onClick={onClose}>
            Close
          </Button>
        </Space>
      );
    }
    return (
      <Space align="center" vertical size="middle" style={{ width: "100%" }}>
        <Alert
          type="info"
          title="Finalizing membership change"
          description="Payment was submitted. CoCalc is updating your membership and confirming the new state."
        />
        <Spin />
        <Button type="primary" onClick={onClose}>
          Close
        </Button>
      </Space>
    );
  }

  function renderSelectedStep() {
    if (!selectedTierId) return null;
    return (
      <Space vertical size="middle" style={{ width: "100%" }}>
        {quoteLoading && <Spin />}
        {quoteError && place !== "processing" && (
          <Alert type="error" title={quoteError} />
        )}
        {quote &&
          quote.allowed === false &&
          quote.reason &&
          !paymentRequired &&
          !trialSetupRequired && <Alert type="error" title={quote.reason} />}
        {place === "checkout" && renderCheckoutStep()}
        {place === "processing" && renderProcessingStep()}
        {place === "done" && (
          <Space align="center" vertical style={{ width: "100%" }}>
            <Alert type="success" title="Membership updated." />
            <Button type="primary" onClick={onClose}>
              Close
            </Button>
          </Space>
        )}
      </Space>
    );
  }

  function renderModalBody() {
    if (loading) {
      return (
        <div style={{ textAlign: "center", padding: "20px 0" }}>
          <Spin />
        </div>
      );
    }
    if (error) {
      return <Alert type="error" title={error} />;
    }
    if (renewalInProgress) {
      return (
        <Space align="center" vertical size="middle" style={{ width: "100%" }}>
          <Alert
            showIcon
            type="info"
            title="Membership renewal in progress"
            description="Membership changes are temporarily unavailable while the current renewal is being processed."
          />
          <Button type="primary" onClick={onClose}>
            Close
          </Button>
        </Space>
      );
    }
    if (place === "choose") {
      return renderChooseStep();
    }
    return renderSelectedStep();
  }

  return (
    <Modal
      footer={null}
      open={open}
      onCancel={onClose}
      onOk={onClose}
      style={{ maxWidth: "calc(100vw - 32px)" }}
      width={modalWidth}
      title="Change Membership"
    >
      {renderModalBody()}
      {billingSetupOpen ? (
        <BillingSetupModal
          onCancel={() => setBillingSetupOpen(false)}
          onFinished={() => {
            setBillingSetupOpen(false);
            setQuoteRefreshKey((value) => value + 1);
          }}
          requirePaymentMethod={trialRequiresPaymentMethod}
        />
      ) : null}
      <FreshAuthModal {...freshAuthModalProps} />
    </Modal>
  );
}
